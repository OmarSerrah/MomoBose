// Adapted from Jeremy Leff's MIT-licensed BT Audio Tray. See THIRD_PARTY_NOTICES.md.
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

namespace BTAudioTray;

/// <summary>Short-lived single-value cache. Invalidate() also discards a load that was
/// already in flight, so a result computed before a state change is never kept.</summary>
internal sealed class TtlCache<T>(long ttlMilliseconds) where T : class
{
    readonly object gate = new();
    T? value; long loadedAt; long loadedVersion; long version;
    public void Invalidate() => Interlocked.Increment(ref version);
    public T Get(Func<T> load)
    {
        lock (gate)
        {
            long seen = Interlocked.Read(ref version);
            if (value != null && loadedVersion == seen && Environment.TickCount64 - loadedAt < ttlMilliseconds) return value;
            var fresh = load();
            value = fresh; loadedAt = Environment.TickCount64; loadedVersion = seen;
            return fresh;
        }
    }
}

/// <summary>
/// Connects and disconnects Bluetooth audio devices through the AUDIO DRIVER, not the
/// Bluetooth stack. This is the approach used by ToothTray and is the only reliable way
/// on Windows: "it is the driver that connects the bluetooth device to Windows' audio
/// system." We reach the driver's Kernel Streaming filter from the audio endpoint and
/// send KSPROPERTY_ONESHOT_RECONNECT / _DISCONNECT (KSPROPSETID_BtAudio).
///
/// WinRT BluetoothDevice + RFCOMM nudges and BluetoothSetServiceState were both tried
/// and failed: the link dropped within ~1.5s and the A2DP audio profile never engaged.
/// The KS path connects and the endpoint goes ACTIVE within ~2s.
/// </summary>
internal static class BluetoothManager
{
    /// <summary>A Bluetooth audio device, surfaced via its render audio endpoint.</summary>
    public record BtDevice(string EndpointId, string Name, bool IsConnected, Guid? ContainerId = null, bool IsDefault = false);

    internal static BtDevice? MatchDevice(string name, Guid? containerId, int sameNameCount, IEnumerable<BtDevice> endpoints)
    {
        var devices = endpoints.ToArray();
        if (containerId.HasValue && containerId != Guid.Empty)
        {
            var exact = devices.Where(d => d.ContainerId == containerId).OrderByDescending(d => d.IsConnected).ThenByDescending(d => d.IsDefault).ToArray();
            if (exact.Length > 0) return exact[0];
        }
        // Fallback for drivers without ContainerId. Never match another physical
        // device with the same name or a known, different hardware identity.
        if (sameNameCount != 1) return null;
        var matches = devices.Where(d => d.Name.Equals(name, StringComparison.OrdinalIgnoreCase)
            && (!containerId.HasValue || !d.ContainerId.HasValue || d.ContainerId == containerId)).ToArray();
        return matches.Length == 1 ? matches[0] : null;
    }

    private static readonly Guid KSPROPSETID_BtAudio = new("7FA06C40-B8F6-4C7E-8556-E8C33A12E54D");
    private const uint KSPROPERTY_ONESHOT_RECONNECT = 0;
    private const uint KSPROPERTY_ONESHOT_DISCONNECT = 1;
    private const uint KSPROPERTY_TYPE_GET = 0x00000001;
    private const uint KSPROPERTY_TYPE_BASICSUPPORT = 0x00000200;
    private const int CLSCTX_ALL = 23;

    /// <summary>
    /// All Bluetooth audio render devices (active or unplugged). A device is "connected"
    /// when its endpoint is ACTIVE. We identify Bluetooth endpoints by their interface
    /// being a Bluetooth audio enumerator rather than a sound card.
    /// </summary>
    public static List<BtDevice> GetBluetoothAudioDevices() => new(deviceCache.Get(EnumerateBluetoothAudioDevices));

    static readonly TtlCache<List<BtDevice>> deviceCache = new(2000);
    // Endpoint id -> whether its KS filter is Bluetooth, valid for the state it was probed in.
    static readonly ConcurrentDictionary<string, (bool IsBluetooth, int State)> endpointKinds = new();
    public static void InvalidateCache() => deviceCache.Invalidate();

    static List<BtDevice> EnumerateBluetoothAudioDevices()
    {
        var result = new List<BtDevice>();
        var defaultId = AudioManager.GetDefaultRenderEndpointId();
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        try
        {
            enumerator.EnumAudioEndpoints(EDataFlow.eRender,
                DEVICE_STATE_ACTIVE | DEVICE_STATE_UNPLUGGED, out var collection);
            collection.GetCount(out int count);
            for (int i = 0; i < count; i++)
            {
                collection.Item(i, out var device);
                try
                {
                    var containerId = GetContainerId(device);
                    // Some Windows audio drivers do not expose the optional KS
                    // reconnect property. The paired Bluetooth container still
                    // identifies their audio endpoints without touching playback.
                    device.GetId(out string id);
                    device.GetState(out int state);
                    if (!DeviceIdentity.IsBluetoothContainer(containerId) && !IsBluetoothEndpointCached(id, state, device)) continue;
                    string name = GetFriendlyName(device);
                    result.Add(new BtDevice(id, name, state == DEVICE_STATE_ACTIVE, containerId, id == defaultId));
                }
                finally { Marshal.ReleaseComObject(device); }
            }
            Marshal.ReleaseComObject(collection);
        }
        finally { Marshal.ReleaseComObject(enumerator); }

        // Collapse duplicates: AirPods expose a "Headphones" (A2DP) and a "Headset" (HFP)
        // endpoint with near-identical names. Prefer the connected default output.
        return result
            .GroupBy(d => (Name: CleanName(d.Name).ToUpperInvariant(), d.ContainerId))
            .Select(g => g.OrderByDescending(d => d.IsConnected).ThenByDescending(d => d.IsDefault).First() with { Name = CleanName(g.First().Name) })
            .OrderBy(d => d.Name)
            .ToList();
    }

    /// <summary>
    /// True if the endpoint is a Bluetooth audio device. The authoritative test: its KS
    /// filter supports the KSPROPSETID_BtAudio property set. Sound cards and virtual
    /// devices (Voicemeeter, HD Audio, etc.) return ERROR_NOT_FOUND; only Bluetooth audio
    /// drivers respond. This is far more reliable than sniffing device-path strings.
    /// </summary>
    private static bool IsBluetoothEndpointCached(string id, int state, IMMDevice device)
    {
        if (endpointKinds.TryGetValue(id, out var known) && known.State == state) return known.IsBluetooth;
        bool isBluetooth = IsBluetoothEndpoint(device);
        endpointKinds[id] = (isBluetooth, state);
        return isBluetooth;
    }

    private static bool IsBluetoothEndpoint(IMMDevice device)
    {
        IKsControl? ks = null;
        try
        {
            ks = GetKsControl(device);
            if (ks == null) return false;
            var prop = new KSPROPERTY
            {
                Set = KSPROPSETID_BtAudio,
                Id = KSPROPERTY_ONESHOT_RECONNECT,
                Flags = KSPROPERTY_TYPE_BASICSUPPORT,
            };
            IntPtr buf = Marshal.AllocHGlobal(64);
            try
            {
                int hr = ks.KsProperty(ref prop, (uint)Marshal.SizeOf<KSPROPERTY>(), buf, 64, out _);
                return hr >= 0;
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        catch { return false; }
        finally { if (ks != null) Marshal.ReleaseComObject(ks); }
    }

    /// <summary>True if the endpoint is currently ACTIVE (i.e. connected). Cheap: no
    /// topology walk, just a state read on the one endpoint.</summary>
    public static bool IsEndpointActive(string endpointId)
    {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        try
        {
            if (enumerator.GetDevice(endpointId, out var dev) < 0 || dev == null) return false;
            try { dev.GetState(out int state); return state == DEVICE_STATE_ACTIVE; }
            finally { Marshal.ReleaseComObject(dev); }
        }
        finally { Marshal.ReleaseComObject(enumerator); }
    }

    /// <summary>Connect the device behind this endpoint via the audio driver.</summary>
    public static bool Connect(string endpointId) =>
        SendOneShot(endpointId, KSPROPERTY_ONESHOT_RECONNECT);

    /// <summary>Disconnect the device behind this endpoint via the audio driver.</summary>
    public static bool Disconnect(string endpointId) =>
        SendOneShot(endpointId, KSPROPERTY_ONESHOT_DISCONNECT);

    private static bool SendOneShot(string endpointId, uint propertyId)
    {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        try
        {
            int hr = enumerator.GetDevice(endpointId, out var endpoint);
            if (hr < 0 || endpoint == null) return false;
            try
            {
                var ks = GetKsControl(endpoint);
                if (ks == null) return false;
                try
                {
                    var prop = new KSPROPERTY
                    {
                        Set = KSPROPSETID_BtAudio,
                        Id = propertyId,
                        Flags = KSPROPERTY_TYPE_GET,
                    };
                    int r = ks.KsProperty(ref prop, (uint)Marshal.SizeOf<KSPROPERTY>(),
                        IntPtr.Zero, 0, out _);
                    return r >= 0;
                }
                finally { Marshal.ReleaseComObject(ks); }
            }
            finally { Marshal.ReleaseComObject(endpoint); }
        }
        finally { Marshal.ReleaseComObject(enumerator); }
    }

    /// <summary>
    /// Walk from an audio endpoint through its device topology to the connected adapter
    /// part, then activate IKsControl on that part's topology object. That control talks
    /// to the Bluetooth audio driver filter.
    /// </summary>
    private static IKsControl? GetKsControl(IMMDevice endpoint)
    {
        Guid iidTopo = typeof(IDeviceTopology).GUID;
        if (endpoint.Activate(ref iidTopo, CLSCTX_ALL, IntPtr.Zero, out object topoObj) < 0)
            return null;
        var topology = (IDeviceTopology)topoObj;
        try
        {
            topology.GetConnectorCount(out uint cc);
            for (uint i = 0; i < cc; i++)
            {
                topology.GetConnector(i, out IConnector conn);
                try
                {
                    conn.IsConnected(out bool connected);
                    if (!connected) continue;
                    conn.GetConnectedTo(out IConnector other);
                    try
                    {
                        var otherPart = (IPart)other;
                        otherPart.GetTopologyObject(out IDeviceTopology otherTopo);
                        try
                        {
                            otherTopo.GetDeviceId(out string devId);
                            var ks = ActivateKsControl(devId);
                            if (ks != null) return ks;
                        }
                        finally { Marshal.ReleaseComObject(otherTopo); }
                    }
                    finally { Marshal.ReleaseComObject(other); }
                }
                finally { Marshal.ReleaseComObject(conn); }
            }
        }
        finally { Marshal.ReleaseComObject(topology); }
        return null;
    }

    private static IKsControl? ActivateKsControl(string deviceId)
    {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        try
        {
            if (enumerator.GetDevice(deviceId, out var dev) < 0 || dev == null) return null;
            try
            {
                Guid iid = typeof(IKsControl).GUID;
                if (dev.Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out object ksObj) < 0 || ksObj == null)
                    return null;
                return (IKsControl)ksObj;
            }
            finally { Marshal.ReleaseComObject(dev); }
        }
        finally { Marshal.ReleaseComObject(enumerator); }
    }

    // Strip the role prefix Windows adds: "Headphones (X)" / "Headset (X)" -> "X".
    internal static string CleanName(string friendlyName)
    {
        var role = Regex.Match(friendlyName, @"^(?:Headphones|Headset|Speakers)\s*\((.*)\)$", RegexOptions.IgnoreCase);
        var inner = role.Success ? role.Groups[1].Value : friendlyName;
        return Regex.Replace(inner, @"(?:\s+Stereo|\s+Hands-Free(?: AG Audio)?| - Find My)$", "", RegexOptions.IgnoreCase).Trim();
    }

    private static Guid? GetContainerId(IMMDevice device)
    {
        if (device.OpenPropertyStore(STGM_READ, out var store) < 0) return null;
        try
        {
            var key = new PROPERTYKEY { fmtid = new("8c7ed206-3f8a-4827-b3ab-ae9e1faefc6c"), pid = 2 };
            if (store.GetValue(ref key, out var value) < 0) return null;
            try { return value.vt == 72 /* VT_CLSID */ && value.pwszVal != IntPtr.Zero ? Marshal.PtrToStructure<Guid>(value.pwszVal) : null; }
            finally { PropVariantClear(ref value); }
        }
        finally { Marshal.ReleaseComObject(store); }
    }

    private static string GetFriendlyName(IMMDevice device)
    {
        device.OpenPropertyStore(STGM_READ, out var store);
        try
        {
            var key = PKEY_Device_FriendlyName;
            store.GetValue(ref key, out var pv);
            try { return Marshal.PtrToStringUni(pv.pwszVal) ?? "(unknown)"; }
            finally { PropVariantClear(ref pv); }
        }
        finally { Marshal.ReleaseComObject(store); }
    }

    // ===================================================================
    //  COM / KS interop
    // ===================================================================
    private const int DEVICE_STATE_ACTIVE = 0x1;
    private const int DEVICE_STATE_UNPLUGGED = 0x8;
    private const int STGM_READ = 0x0;

    private enum EDataFlow { eRender, eCapture, eAll }

    // PKEY_Device_FriendlyName {a45c254e-...},14 ; PKEY_Device_InstanceId is {78c34fc8-...},256
    private static PROPERTYKEY PKEY_Device_FriendlyName = new()
    { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };

    [StructLayout(LayoutKind.Sequential)]
    public struct KSPROPERTY { public Guid Set; public uint Id; public uint Flags; }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROPERTYKEY { public Guid fmtid; public int pid; }

    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct PROPVARIANT { [FieldOffset(0)] public short vt; [FieldOffset(8)] public IntPtr pwszVal; }

    [DllImport("ole32.dll")] private static extern int PropVariantClear(ref PROPVARIANT pvar);

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] private class MMDeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(EDataFlow flow, int mask, out IMMDeviceCollection col);
        [PreserveSig] int GetDefaultAudioEndpoint(EDataFlow flow, int role, out IMMDevice dev);
        [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice dev);
        [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr c);
        [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr c);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceCollection { [PreserveSig] int GetCount(out int c); [PreserveSig] int Item(int i, out IMMDevice d); }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
        [PreserveSig] int OpenPropertyStore(int access, out IPropertyStore store);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetState(out int state);
    }

    [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore
    {
        [PreserveSig] int GetCount(out int c); [PreserveSig] int GetAt(int i, out PROPERTYKEY k);
        [PreserveSig] int GetValue(ref PROPERTYKEY k, out PROPVARIANT v);
        [PreserveSig] int SetValue(ref PROPERTYKEY k, ref PROPVARIANT v); [PreserveSig] int Commit();
    }

    [ComImport, Guid("2A07407E-6497-4A18-9787-32F79BD0D98F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDeviceTopology
    {
        [PreserveSig] int GetConnectorCount(out uint count);
        [PreserveSig] int GetConnector(uint index, out IConnector connector);
        [PreserveSig] int GetSubunitCount(out uint count);
        [PreserveSig] int GetSubunit(uint index, out IntPtr subunit);
        [PreserveSig] int GetPartById(uint id, out IntPtr part);
        [PreserveSig] int GetDeviceId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetSignalPath(IntPtr from, IntPtr to, bool rejectMixed, out IntPtr parts);
    }

    [ComImport, Guid("9c2c4058-23f5-41de-877a-df3af236a09e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IConnector
    {
        [PreserveSig] int GetType(out int type);
        [PreserveSig] int GetDataFlow(out int flow);
        [PreserveSig] int ConnectTo(IConnector other);
        [PreserveSig] int Disconnect();
        [PreserveSig] int IsConnected(out bool connected);
        [PreserveSig] int GetConnectedTo(out IConnector other);
        [PreserveSig] int GetConnectorIdConnectedTo([MarshalAs(UnmanagedType.LPWStr)] out string id, out IntPtr x);
        [PreserveSig] int GetDeviceIdConnectedTo([MarshalAs(UnmanagedType.LPWStr)] out string id);
    }

    [ComImport, Guid("AE2DE0E4-5BCA-4F2D-AA46-5D13F8FDB3A9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPart
    {
        [PreserveSig] int GetName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        [PreserveSig] int GetLocalId(out uint id);
        [PreserveSig] int GetGlobalId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetPartType(out int t);
        [PreserveSig] int GetSubType(out Guid g);
        [PreserveSig] int GetControlInterfaceCount(out uint c);
        [PreserveSig] int GetControlInterface(uint i, out IntPtr ci);
        [PreserveSig] int EnumPartsIncoming(out IntPtr parts);
        [PreserveSig] int EnumPartsOutgoing(out IntPtr parts);
        [PreserveSig] int GetTopologyObject(out IDeviceTopology topo);
    }

    [ComImport, Guid("28F54685-06FD-11D2-B27A-00A0C9223196"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IKsControl
    {
        [PreserveSig] int KsProperty(ref KSPROPERTY prop, uint propLen, IntPtr data, uint dataLen, out uint bytesReturned);
        [PreserveSig] int KsMethod(IntPtr m, uint mLen, IntPtr data, uint dataLen, out uint bytesReturned);
        [PreserveSig] int KsEvent(IntPtr e, uint eLen, IntPtr data, uint dataLen, out uint bytesReturned);
    }
}
