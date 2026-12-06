using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Serialization;
using BTAudioTray;

internal static class Program
{
    // Threading model:
    //  - Main thread: reads stdin lines and dispatches only; never does slow work.
    //  - Audio worker (STA): list/audioStatus/selectOutput/volume/reconnectAudio/disconnect, in order.
    //  - Connect: its own STA thread per request (up to ~18s), superseded via the generation counter.
    //  - Write worker: write requests, in order, so packets are never behind slow audio work.
    //  - close runs inline on the reader thread; disposing the socket unblocks a stuck Send/Connect.
    // SocketLock guards socket, pending, readerCancellation and generation.
    static readonly object OutputLock = new();
    static readonly object SocketLock = new();
    static Socket? socket;
    static Socket? pending;
    static CancellationTokenSource? readerCancellation;
    static long generation;
    static readonly BlockingCollection<Action> audioQueue = new();
    static readonly BlockingCollection<Action> writeQueue = new();
    const string Superseded = "The headphone connection request was superseded.";
    static void Emit(object message) { lock (OutputLock) Console.WriteLine(JsonSerializer.Serialize(message)); }
    // Tears down the current (or in-flight) connection without emitting `disconnected`.
    // Returns the new generation so a caller can detect being superseded.
    static long Close()
    {
        lock (SocketLock)
        {
            long next = ++generation;
            CancelReader();
            var current = socket; socket = null;
            var attempt = pending; pending = null;
            try { current?.Dispose(); } catch { }
            try { attempt?.Dispose(); } catch { }
            return next;
        }
    }
    static void CancelReader()
    {
        try { readerCancellation?.Cancel(); } catch { }
        readerCancellation?.Dispose(); readerCancellation = null;
    }
    // A real connection loss: emits `disconnected` exactly once, and only if this
    // socket is still the current one (never after an intentional Close()).
    static bool Drop(Socket lost, long epoch)
    {
        lock (SocketLock)
        {
            if (generation != epoch || !ReferenceEquals(socket, lost)) return false;
            generation++;
            CancelReader();
            socket = null;
            try { lost.Dispose(); } catch { }
            Emit(new { @event = "disconnected" });
            return true;
        }
    }
    static void StartWorker(string name, BlockingCollection<Action> queue, bool sta)
    {
        var thread = new Thread(() => { foreach (var work in queue.GetConsumingEnumerable()) work(); }) { IsBackground = true, Name = name };
        if (sta) thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
    }
    static void RunSta(Action action)
    {
        var thread = new Thread(() => action()) { IsBackground = true, Name = "connect" };
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
    }
    static void Respond(int id, Func<object> handler)
    {
        try { Emit(new { id, result = handler() }); }
        catch (Exception error) { Emit(new { id, error = error.GetBaseException().Message }); }
    }
    [STAThread]
    static void Main()
    {
        StartWorker("audio", audioQueue, sta: true);
        StartWorker("write", writeQueue, sta: false);
        Radio.Watch(state => Emit(new { @event = "adapter", state.present, state.poweredOn }));
        string? line;
        while ((line = Console.ReadLine()) != null)
        {
            if (line.Length > 8192) continue;
            int id = 0;
            try
            {
                using var doc = JsonDocument.Parse(line);
                id = doc.RootElement.GetProperty("id").GetInt32();
                var method = doc.RootElement.GetProperty("method").GetString();
                var request = doc.RootElement.Clone();
                int requestId = id;
                switch (method)
                {
                    case "write": writeQueue.Add(() => Respond(requestId, () => Write(request))); break;
                    case "close": Respond(requestId, () => { Close(); return new { }; }); break;
                    case "adapter": Respond(requestId, () => Radio.Read()); break;
                    case "connect": RunSta(() => Respond(requestId, () => Connect(request))); break;
                    case "list": case "disconnect": case "reconnectAudio": case "audioStatus": case "selectOutput": case "volume":
                        audioQueue.Add(() => Respond(requestId, () => Audio(method, request))); break;
                    default: throw new Exception("Unknown Bluetooth operation.");
                }
            }
            catch (Exception error) { Emit(new { id, error = error.GetBaseException().Message }); }
        }
        Close();
    }
    static object Write(JsonElement request)
    {
        Socket? current; long epoch;
        lock (SocketLock) { current = socket; epoch = generation; }
        if (current is null) throw new Exception("Headphone settings are not connected.");
        var hex = request.GetProperty("hex").GetString()!;
        if (hex.Length > 518 || hex.Length % 2 != 0) throw new Exception("Invalid headphone packet.");
        var bytes = Convert.FromHexString(hex); int sent = 0;
        try
        {
            while (sent < bytes.Length)
            {
                int count = current.Send(bytes, sent, bytes.Length - sent, SocketFlags.None);
                if (count <= 0) throw new SocketException((int)SocketError.ConnectionReset);
                sent += count;
            }
        }
        catch (Exception error) when (error is SocketException or ObjectDisposedException or IOException)
        {
            bool timedOut = error is SocketException { SocketErrorCode: SocketError.TimedOut };
            // A partial packet or a dead peer leaves the stream unusable; a clean timeout
            // before any byte was sent does not.
            if (sent > 0 || !timedOut) Drop(current, epoch);
            throw new Exception(timedOut && sent == 0 ? "Timed out sending to the headphones." : "The headphone connection closed while sending.");
        }
        return new { };
    }
    static object Connect(JsonElement request)
    {
        Guid? service = null;
        if (request.TryGetProperty("serviceUuid", out var serviceProperty))
        {
            if (!Guid.TryParse(serviceProperty.GetString(), out var parsed) ||
                (parsed != new Guid("96cc203e-5068-46ad-b32d-e316f5e069ba") && parsed != new Guid("956c7b26-d49a-4ba8-b03f-b17d393cb6e2"))) throw new Exception("Unsupported headphone service.");
            service = parsed;
        }
        else if (!request.TryGetProperty("channel", out var channelProperty) || channelProperty.GetInt32() != 8) throw new Exception("Unsupported headphone channel.");
        var address = request.GetProperty("address").GetString()!;
        var remote = new BluetoothEndpoint(address, service.HasValue ? 0u : 8u, service);
        remote.Serialize(); // Rejects a malformed address before anything is torn down.
        var device = Paired.Find(address);
        if (request.TryGetProperty("existingOnly", out var existingOnly) && existingOnly.GetBoolean() && !device.connected && Endpoint(device)?.IsConnected != true) throw new Exception("The existing headphone connection is no longer available.");
        long mine = Close();
        Paired.Invalidate();
        // A just-closed RFCOMM channel can still be reported busy by Windows; retry
        // briefly inside the overall 18s budget, unless a newer connect/close supersedes us.
        var clock = Stopwatch.StartNew();
        Socket? candidate = null;
        for (int attempt = 0; attempt < 4 && candidate == null; attempt++)
        {
            if (attempt > 0)
            {
                if (clock.ElapsedMilliseconds + 400 >= 18000) break;
                Thread.Sleep(400);
            }
            var remaining = 18000 - clock.ElapsedMilliseconds;
            if (remaining <= 0) break;
            // AF_BTH = 32, SOCK_STREAM = 1, BTHPROTO_RFCOMM = 3.
            var attemptSocket = new Socket((AddressFamily)32, SocketType.Stream, (ProtocolType)3);
            lock (SocketLock)
            {
                if (generation != mine) { attemptSocket.Dispose(); throw new Exception(Superseded); }
                pending = attemptSocket;
            }
            // ConnectEx is not available on every Bluetooth provider. Use Winsock's
            // ordinary connect on a worker, bounded by disposal on timeout.
            // A service GUID asks Windows SDP for Sony's RFCOMM port;
            // channel 8 remains specific to the Bose QC45 backend.
            try
            {
                Task.Run(() => attemptSocket.Connect(remote)).WaitAsync(TimeSpan.FromMilliseconds(remaining)).GetAwaiter().GetResult();
                candidate = attemptSocket;
            }
            catch (Exception error)
            {
                attemptSocket.Dispose();
                lock (SocketLock) { if (ReferenceEquals(pending, attemptSocket)) pending = null; if (generation != mine) throw new Exception(Superseded); }
                if (error is TimeoutException) break;
            }
        }
        if (candidate == null) throw new Exception("Could not connect to headphone settings. Turn the headphones on, close the headphone app on your phone, and free a multipoint slot if needed.");
        string? localAddress = null;
        lock (SocketLock)
        {
            if (generation != mine) { candidate.Dispose(); throw new Exception(Superseded); }
            pending = null;
            candidate.SendTimeout = 5000;
            try { localAddress = (candidate.LocalEndPoint as BluetoothEndpoint)?.BluetoothAddress; } catch { }
            socket = candidate; readerCancellation = new CancellationTokenSource();
            var token = readerCancellation.Token; var epoch = generation; var connection = candidate;
            _ = Task.Run(async () =>
            {
                var buffer = new byte[2048];
                try
                {
                    while (!token.IsCancellationRequested)
                    {
                        int count = await connection.ReceiveAsync(buffer, SocketFlags.None, token);
                        if (count == 0) break;
                        lock (SocketLock) { if (generation == epoch) Emit(new { @event = "data", hex = Convert.ToHexString(buffer.AsSpan(0, count)).ToLowerInvariant() }); }
                    }
                }
                catch (OperationCanceledException) { }
                catch (Exception error) { if (!token.IsCancellationRequested) Console.Error.WriteLine($"Headphone receive failed: {error.Message}"); }
                finally { Drop(connection, epoch); }
            });
        }
        Paired.Invalidate();
        return device with { localAddress = localAddress };
    }
    static object Audio(string? method, JsonElement request)
    {
        switch (method)
        {
            case "list": return Paired.List(includeAudioState: true);
            case "disconnect":
            {
                Paired.Invalidate();
                var device = Paired.Find(request.GetProperty("address").GetString()!); Close();
                var endpoint = Endpoint(device);
                try { if (endpoint != null && !BluetoothManager.Disconnect(endpoint.EndpointId)) throw new Exception("Windows could not disconnect audio. Use Bluetooth settings."); }
                finally { Paired.Invalidate(); }
                return new { };
            }
            case "reconnectAudio":
            {
                Paired.Invalidate();
                var device = Paired.Find(request.GetProperty("address").GetString()!);
                var endpoint = Endpoint(device) ?? throw new Exception("No headphone audio endpoint yet. Pair the headphones in Windows Bluetooth settings.");
                try { if (!endpoint.IsConnected && !BluetoothManager.Connect(endpoint.EndpointId)) throw new Exception("Windows could not start audio. Connect through Bluetooth settings."); }
                finally { Paired.Invalidate(); }
                return new { };
            }
            case "audioStatus": case "selectOutput": case "volume":
            {
                if (method == "selectOutput") Paired.Invalidate();
                var device = Paired.Find(request.GetProperty("address").GetString()!);
                var endpoint = Endpoint(device);
                if (method == "selectOutput")
                {
                    if (endpoint == null || !endpoint.IsConnected) throw new Exception("Headphone audio is not ready. Choose your headphones in Sound settings.");
                    try { AudioManager.SetDefaultRenderEndpoint(endpoint.EndpointId); } finally { Paired.Invalidate(); }
                }
                if (method == "volume" && (endpoint == null || !endpoint.IsConnected)) throw new Exception("Headphone audio is not connected.");
                var volume = AudioManager.ReadVolume(endpoint?.IsConnected == true ? endpoint.EndpointId : null, method == "volume" ? request.GetProperty("value").GetInt32() : null);
                var defaultId = AudioManager.GetDefaultRenderEndpointId();
                return new { available = endpoint?.IsConnected ?? false, isDefault = endpoint != null && endpoint.IsConnected && defaultId == endpoint.EndpointId, name = endpoint?.Name, volume = volume.Volume, volumeWritable = volume.Writable, muted = volume.Muted };
            }
            default: throw new Exception("Unknown Bluetooth operation.");
        }
    }
    // Both lookups below are cached (a couple of seconds), so audioStatus polling is cheap.
    static BluetoothManager.BtDevice? Endpoint(Paired.Device device)
    {
        return BluetoothManager.MatchDevice(device.name, device.containerId,
            Paired.List().Count(d => d.name.Equals(device.name, StringComparison.OrdinalIgnoreCase)),
            BluetoothManager.GetBluetoothAudioDevices());
    }
}


// The computer's Bluetooth radio. Win32 only, so this file still builds for plain net8.0.
internal static class Radio
{
    public record State(bool present, bool poweredOn);
    public static State Read()
    {
        var search = new FindParams { size = Marshal.SizeOf<FindParams>() };
        var find = BluetoothFindFirstRadio(ref search, out var radio);
        if (find == IntPtr.Zero)
        {
            // Some Windows versions hide the radio entirely while Bluetooth is switched off.
            // With paired devices on record, "off" is the useful answer, not "no adapter".
            bool paired; try { paired = Paired.List().Count > 0; } catch { paired = false; }
            return new(paired, false);
        }
        try
        {
            if (BluetoothIsConnectable(radio)) return new(true, true);
            // Not connectable can also mean "Allow Bluetooth devices to connect to this computer"
            // is unchecked while the radio is on. A live link proves the radio is on.
            bool linked; try { linked = Paired.List().Any(d => d.connected); } catch { linked = false; }
            return new(true, linked);
        }
        finally { CloseHandle(radio); BluetoothFindRadioClose(find); }
    }
    // Pushes a change as soon as it is seen, so the app never waits for its own poll.
    public static void Watch(Action<State> changed)
    {
        var thread = new Thread(() =>
        {
            State? last = null;
            while (true)
            {
                try { var now = Read(); if (last != null && now != last) changed(now); last = now; }
                catch (Exception error) { Console.Error.WriteLine($"Bluetooth radio check: {error.Message}"); }
                Thread.Sleep(1000);
            }
        }) { IsBackground = true, Name = "radio" };
        thread.Start();
    }
    [StructLayout(LayoutKind.Sequential)] struct FindParams { public int size; }
    [DllImport("bthprops.cpl", SetLastError = true)] static extern IntPtr BluetoothFindFirstRadio(ref FindParams search, out IntPtr radio);
    [DllImport("bthprops.cpl")] [return: MarshalAs(UnmanagedType.Bool)] static extern bool BluetoothFindRadioClose(IntPtr find);
    [DllImport("bthprops.cpl")] [return: MarshalAs(UnmanagedType.Bool)] static extern bool BluetoothIsConnectable(IntPtr radio);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] static extern bool CloseHandle(IntPtr handle);
}

internal sealed class BluetoothEndpoint(string address, uint channel, Guid? service = null) : EndPoint
{
    public string BluetoothAddress => address;
    public override AddressFamily AddressFamily => (AddressFamily)32;
    public override SocketAddress Serialize()
    {
        // SOCKADDR_BTH is pack(1): USHORT family, ULONGLONG address, GUID service, ULONG port.
        var serialized = new SocketAddress((AddressFamily)32, 30);
        var digits = address.Replace(":", "").Replace("-", "");
        if (digits.Length != 12 || !ulong.TryParse(digits, System.Globalization.NumberStyles.AllowHexSpecifier, null, out var number)) throw new FormatException("Invalid Bluetooth address.");
        var bytes = BitConverter.GetBytes(number);
        for (int i = 0; i < 8; i++) serialized[2 + i] = bytes[i];
        if (service.HasValue)
        {
            var guid = service.Value.ToByteArray();
            for (int i = 0; i < 16; i++) serialized[10 + i] = guid[i];
        }
        var port = BitConverter.GetBytes(channel);
        for (int i = 0; i < 4; i++) serialized[26 + i] = port[i];
        return serialized;
    }
    public override EndPoint Create(SocketAddress socketAddress)
    {
        var bytes = new byte[8];
        for (int i = 0; i < 8; i++) bytes[i] = socketAddress[2 + i];
        var raw = BitConverter.ToUInt64(bytes).ToString("X12");
        return new BluetoothEndpoint(string.Join(":", Enumerable.Range(0, 6).Select(i => raw.Substring(i * 2, 2))), 0);
    }
}

internal static class Paired
{
    public record Device(string address, string name, bool connected,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? vendorId = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? productId = null,
        [property: JsonIgnore] Guid? containerId = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? localAddress = null);
    // Enumeration (BluetoothFindFirstDevice + SetupDi identity refresh) is slow, so share it briefly.
    static readonly TtlCache<List<Device>> cache = new(2500);
    public static void Invalidate() { cache.Invalidate(); BluetoothManager.InvalidateCache(); }
    public static Device Find(string address)
    {
        Device? Lookup() => List().SingleOrDefault(d => d.address.Equals(address, StringComparison.OrdinalIgnoreCase));
        var found = Lookup();
        if (found == null) { Invalidate(); found = Lookup(); } // The cache may predate a just-finished pairing.
        return found ?? throw new Exception("Pair your headphones in Windows Bluetooth settings first.");
    }
    public static List<Device> List(bool includeAudioState = false)
    {
        var list = new List<Device>(cache.Get(Enumerate));
        if (includeAudioState)
        {
            // Audio endpoints can be active before the Bluetooth enumeration
            // cache reports the connection. Observe that link without routing it.
            try
            {
                var endpoints = BluetoothManager.GetBluetoothAudioDevices();
                list = list.Select(d => d with { connected = d.connected || BluetoothManager.MatchDevice(d.name, d.containerId,
                    list.Count(other => other.name.Equals(d.name, StringComparison.OrdinalIgnoreCase)), endpoints)?.IsConnected == true }).ToList();
            }
            catch (Exception error) { Console.Error.WriteLine($"Windows audio discovery: {error.Message}"); }
        }
        return list;
    }
    static List<Device> Enumerate()
    {
        var list = new List<Device>();
        var search = new Search { size = Marshal.SizeOf<Search>(), authenticated = true, remembered = true, connected = true, inquiry = false, timeout = 1 };
        var info = new Info { size = Marshal.SizeOf<Info>(), name = "" };
        var handle = BluetoothFindFirstDevice(ref search, ref info);
        if (handle == IntPtr.Zero) return list;
        try
        {
            do
            {
                if (((info.deviceClass >> 8) & 0x1f) == 4 || info.name.Contains("bose", StringComparison.OrdinalIgnoreCase) || info.name.Equals("Ghost", StringComparison.OrdinalIgnoreCase) || info.name.Contains("airpods", StringComparison.OrdinalIgnoreCase))
                {
                    string raw = info.address.ToString("X12");
                    var identity = DeviceIdentity.Find(raw);
                    list.Add(new Device(string.Join(":", Enumerable.Range(0, 6).Select(i => raw.Substring(i * 2, 2))), info.name, info.connected,
                        identity?.VendorId, identity?.ProductId, identity?.ContainerId));
                }
                info.size = Marshal.SizeOf<Info>();
            } while (BluetoothFindNextDevice(handle, ref info));
        }
        finally { BluetoothFindDeviceClose(handle); }
        return list;
    }
    [StructLayout(LayoutKind.Sequential)] struct SystemTime { public ushort year, month, dayOfWeek, day, hour, minute, second, milliseconds; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Info
    {
        public int size; public ulong address; public uint deviceClass;
        [MarshalAs(UnmanagedType.Bool)] public bool connected;
        [MarshalAs(UnmanagedType.Bool)] public bool remembered;
        [MarshalAs(UnmanagedType.Bool)] public bool authenticated;
        public SystemTime lastSeen, lastUsed;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 248)] public string name;
    }
    [StructLayout(LayoutKind.Sequential)] struct Search
    {
        public int size;
        [MarshalAs(UnmanagedType.Bool)] public bool authenticated;
        [MarshalAs(UnmanagedType.Bool)] public bool remembered;
        [MarshalAs(UnmanagedType.Bool)] public bool unknown;
        [MarshalAs(UnmanagedType.Bool)] public bool connected;
        [MarshalAs(UnmanagedType.Bool)] public bool inquiry;
        public byte timeout; public IntPtr radio;
    }
    [DllImport("bthprops.cpl", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr BluetoothFindFirstDevice(ref Search search, ref Info info);
    [DllImport("bthprops.cpl", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] static extern bool BluetoothFindNextDevice(IntPtr handle, ref Info info);
    [DllImport("bthprops.cpl")] [return: MarshalAs(UnmanagedType.Bool)] static extern bool BluetoothFindDeviceClose(IntPtr handle);
}
