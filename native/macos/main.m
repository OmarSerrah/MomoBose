#import <Foundation/Foundation.h>
#import <IOBluetooth/IOBluetooth.h>
#import <CoreAudio/CoreAudio.h>
#import <math.h>
#import <AppKit/AppKit.h>
#import <signal.h>
#import <unistd.h>
#import <errno.h>

// Optional identity getters: SDP records can omit Apple identity on renamed devices.
@interface IOBluetoothDevice (MomoIdentity)
- (unsigned short)vendorID;
- (unsigned short)productID;
@end

// All Bluetooth objects and delegates live on the main run loop. stdin is read separately.
static void Emit(NSDictionary *object) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:object options:0 error:nil];
    if (!data) return;
    NSMutableData *line = [data mutableCopy]; [line appendBytes:"\n" length:1];
    const uint8_t *bytes = line.bytes; size_t remaining = line.length;
    while (remaining > 0) {
        ssize_t written = write(STDOUT_FILENO, bytes, remaining);
        if (written > 0) { bytes += written; remaining -= (size_t)written; continue; }
        if (written < 0 && errno == EINTR) continue;
        if (written < 0 && errno == EAGAIN) { usleep(1000); continue; }
        exit(0); // EPIPE or any other fatal error: the parent is gone.
    }
}
// Keep a buffer alive briefly after cancelling an in-flight write the stack may still reference.
static void RetainBriefly(id object) {
    if (!object) return;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ (void)object; });
}
// The computer's Bluetooth radio. blueutil's power getter is the most reliable reading;
// it is weak-linked, so the public powerState property is used if it is ever removed.
extern int IOBluetoothPreferenceGetControllerPowerState(void) __attribute__((weak_import));
static NSDictionary *AdapterState(void) {
    IOBluetoothHostController *controller = [IOBluetoothHostController defaultController];
    if (!controller) return @{ @"present": @NO, @"poweredOn": @NO };
    BOOL on = IOBluetoothPreferenceGetControllerPowerState != NULL
        ? IOBluetoothPreferenceGetControllerPowerState() != 0
        : controller.powerState == kBluetoothHCIPowerStateON;
    return @{ @"present": @YES, @"poweredOn": @(on) };
}
static BOOL IsBusyStatus(IOReturn status) {
    return status == kIOReturnBusy || status == kIOReturnExclusiveAccess || status == kIOReturnNotReady || status == kIOReturnNoResources;
}
static NSString *Key(NSString *value) {
    return [[[value lowercaseString] componentsSeparatedByCharactersInSet:[[NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"] invertedSet]] componentsJoinedByString:@""];
}
static NSException *Failure(NSString *reason) { return [NSException exceptionWithName:@"BluetoothError" reason:reason userInfo:nil]; }
static void Check(OSStatus status, NSString *message) {
    if (status != 0) @throw Failure([NSString stringWithFormat:@"%@ (status %d).", message, status]);
}
static NSString *AudioString(AudioDeviceID device, AudioObjectPropertySelector selector) {
    AudioObjectPropertyAddress property = { selector, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    CFStringRef string = NULL; UInt32 size = sizeof(string);
    if (AudioObjectGetPropertyData(device, &property, 0, NULL, &size, &string) != 0 || !string) return @"";
    return CFBridgingRelease(string);
}
// Read only the matched headphone endpoint. Never fall back to the default speaker.
static NSDictionary *Volume(AudioDeviceID device, NSNumber *requested) {
    NSMutableArray<NSNumber *> *elements = [NSMutableArray array], *levels = [NSMutableArray array];
    BOOL writable = YES;
    for (UInt32 element = 0; element <= 2; element++) {
        if (element > 0 && elements.count && elements[0].unsignedIntValue == 0) break;
        AudioObjectPropertyAddress property = { kAudioDevicePropertyVolumeScalar, kAudioDevicePropertyScopeOutput, element };
        Float32 level = 0; UInt32 size = sizeof(level); Boolean settable = false;
        if (!AudioObjectHasProperty(device, &property) || AudioObjectGetPropertyData(device, &property, 0, NULL, &size, &level) || !isfinite(level) || level < 0 || level > 1) continue;
        [elements addObject:@(element)]; [levels addObject:@(level)];
        if (AudioObjectIsPropertySettable(device, &property, &settable) || !settable) writable = NO;
    }
    writable = writable && elements.count > 0;
    Float32 maximum = 0;
    for (NSNumber *level in levels) maximum = fmaxf(maximum, level.floatValue);
    AudioObjectPropertyAddress mute = { kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput, kAudioObjectPropertyElementMain };
    UInt32 muted = 0, muteSize = sizeof(muted);
    BOOL hasMute = AudioObjectHasProperty(device, &mute) && AudioObjectGetPropertyData(device, &mute, 0, NULL, &muteSize, &muted) == 0;
    if (requested) {
        if (!writable) @throw Failure(@"Headphone volume is unavailable. Connect the Headphone audio output first.");
        double percent = requested.doubleValue;
        if (!isfinite(percent) || percent < 0 || percent > 100 || floor(percent) != percent) @throw Failure(@"Volume must be between 0 and 100.");
        Float32 target = percent / 100.0;
        for (NSUInteger i = 0; i < elements.count; i++) {
            // Preserve the stereo balance when there are separate channel controls.
            Float32 level = maximum > 0 ? target * levels[i].floatValue / maximum : target;
            AudioObjectPropertyAddress property = { kAudioDevicePropertyVolumeScalar, kAudioDevicePropertyScopeOutput, elements[i].unsignedIntValue };
            Check(AudioObjectSetPropertyData(device, &property, 0, NULL, sizeof(level), &level), @"Could not change headphone volume");
        }
        if (target > 0 && hasMute && muted) {
            Boolean settable = false;
            if (AudioObjectIsPropertySettable(device, &mute, &settable) == 0 && settable) {
                UInt32 unmuted = 0;
                Check(AudioObjectSetPropertyData(device, &mute, 0, NULL, sizeof(unmuted), &unmuted), @"Could not unmute headphones");
            }
        }
        return Volume(device, nil); // Independent endpoint readback, not the requested value.
    }
    return @{ @"volume": elements.count ? @(lroundf(maximum * 100)) : [NSNull null], @"volumeWritable": @(writable), @"muted": hasMute ? (muted != 0 ? @YES : @NO) : [NSNull null] };
}
static NSDictionary *Audio(NSString *address, NSString *name, BOOL select, NSNumber *requestedVolume) {
    AudioObjectPropertyAddress property = { kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    UInt32 size = 0;
    Check(AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &property, 0, NULL, &size), @"Could not read sound outputs");
    NSMutableData *storage = [NSMutableData dataWithLength:size];
    if (size) Check(AudioObjectGetPropertyData(kAudioObjectSystemObject, &property, 0, NULL, &size, storage.mutableBytes), @"Could not read sound outputs");
    AudioDeviceID *devices = storage.mutableBytes, chosen = 0, uidChosen = 0; NSUInteger matches = 0, uidMatches = 0;
    for (UInt32 i = 0; i < size / sizeof(AudioDeviceID); i++) {
        AudioObjectPropertyAddress streams = { kAudioDevicePropertyStreams, kAudioDevicePropertyScopeOutput, kAudioObjectPropertyElementMain };
        UInt32 bytes = 0;
        if (AudioObjectGetPropertyDataSize(devices[i], &streams, 0, NULL, &bytes) || !bytes) continue;
        NSString *uid = AudioString(devices[i], kAudioDevicePropertyDeviceUID);
        NSString *label = AudioString(devices[i], kAudioObjectPropertyName);
        if (Key(address).length == 12 && [Key(uid) containsString:Key(address)]) { uidChosen = devices[i]; uidMatches++; }
        else if (name.length && [label caseInsensitiveCompare:name] == NSOrderedSame) {
            AudioObjectPropertyAddress transport = { kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
            UInt32 kind = 0, transportSize = sizeof(kind);
            if (!AudioObjectGetPropertyData(devices[i], &transport, 0, NULL, &transportSize, &kind) && (kind == kAudioDeviceTransportTypeBluetooth || kind == kAudioDeviceTransportTypeBluetoothLE)) { chosen = devices[i]; matches++; }
        }
    }
    if (uidMatches) { chosen = uidChosen; matches = uidMatches; }
    if (matches != 1) {
        if (select || requestedVolume) @throw Failure(@"Headphone audio output is not ready or is ambiguous. Choose it in Sound settings.");
        return @{ @"available": @NO, @"isDefault": @NO, @"name": [NSNull null], @"volume": [NSNull null], @"volumeWritable": @NO, @"muted": [NSNull null] };
    }
    property.mSelector = kAudioHardwarePropertyDefaultOutputDevice;
    UInt32 outputSize = sizeof(AudioDeviceID); AudioDeviceID actual = 0;
    if (select) Check(AudioObjectSetPropertyData(kAudioObjectSystemObject, &property, 0, NULL, outputSize, &chosen), @"Could not select Headphone audio output");
    Check(AudioObjectGetPropertyData(kAudioObjectSystemObject, &property, 0, NULL, &outputSize, &actual), @"Could not check sound output");
    NSMutableDictionary *result = [@{ @"available": @YES, @"isDefault": (actual == chosen ? @YES : @NO), @"name": AudioString(chosen, kAudioObjectPropertyName) } mutableCopy];
    [result addEntriesFromDictionary:Volume(chosen, requestedVolume)];
    return result;
}

@interface BluetoothHelper : NSObject <IOBluetoothRFCOMMChannelDelegate>
@property(nonatomic, strong) IOBluetoothRFCOMMChannel *channel;
@property(nonatomic, strong) IOBluetoothDevice *device;
@property(nonatomic, strong) NSNumber *connectRequest;
@property(nonatomic) NSUInteger generation;
@property(nonatomic) BOOL existingOnly;
@property(nonatomic, copy) NSString *serviceUuid;
@property(nonatomic) BOOL sdpPending;
@property(nonatomic) BOOL channelFlowStarted;
@property(nonatomic) NSUInteger openAttempts;
@property(nonatomic, strong) NSMutableDictionary<NSString *, NSMutableArray<NSNumber *> *> *reconnects; // device key -> pending request ids
@property(nonatomic, strong) NSMutableDictionary<NSNumber *, NSMutableDictionary *> *writes; // token -> {request, data, remaining}
@property(nonatomic) NSUInteger writeCounter;
@property(nonatomic, strong) NSMutableDictionary<NSString *, IOBluetoothDevice *> *deviceCache;
- (void)handle:(NSDictionary *)request;
- (void)close;
@end

@implementation BluetoothHelper
- (instancetype)init {
    if ((self = [super init])) {
        _reconnects = [NSMutableDictionary dictionary]; _writes = [NSMutableDictionary dictionary]; _deviceCache = [NSMutableDictionary dictionary];
    }
    return self;
}
- (void)finish:(NSNumber *)request result:(id)result { Emit(@{ @"id": request, @"result": result ?: @{} }); }
- (void)fail:(NSNumber *)request message:(NSString *)message { Emit(@{ @"id": request, @"error": message ?: @"Bluetooth operation failed." }); }
- (IOBluetoothDevice *)find:(NSString *)address {
    NSString *key = [address isKindOfClass:[NSString class]] ? Key(address) : @"";
    if (key.length) {
        IOBluetoothDevice *cached = self.deviceCache[key];
        if (cached && cached.isPaired) return cached;
        [self.deviceCache removeObjectForKey:key];
        if (key.length == 12) {
            NSMutableArray *parts = [NSMutableArray array];
            for (NSUInteger i = 0; i < 12; i += 2) [parts addObject:[key substringWithRange:NSMakeRange(i, 2)]];
            IOBluetoothDevice *direct = [IOBluetoothDevice deviceWithAddressString:[parts componentsJoinedByString:@"-"]];
            if (direct && direct.isPaired) { self.deviceCache[key] = direct; return direct; }
        }
        for (IOBluetoothDevice *device in [IOBluetoothDevice pairedDevices]) if ([Key(device.addressString) isEqualToString:key]) { self.deviceCache[key] = device; return device; }
    }
    @throw Failure(@"Pair your headphones in Bluetooth settings first.");
}
- (NSDictionary *)metadata:(IOBluetoothDevice *)device {
    NSMutableDictionary *result = [@{ @"address": device.addressString ?: @"", @"name": device.name ?: @"Bluetooth headphones", @"connected": @([device isConnected]) } mutableCopy];
    IOBluetoothSDPServiceRecord *record = [device getServiceRecordForUUID:[IOBluetoothSDPUUID uuid16:0x1200]];
    NSNumber *vendor = [[record getAttributeDataElement:0x0201] getNumberValue];
    NSNumber *product = [[record getAttributeDataElement:0x0202] getNumberValue];
    if ([device respondsToSelector:@selector(vendorID)] && device.vendorID) vendor = @(device.vendorID);
    if ([device respondsToSelector:@selector(productID)] && device.productID) product = @(device.productID);
    if (vendor) result[@"vendorId"] = vendor;
    if (product) result[@"productId"] = product;
    if (vendor.unsignedIntValue == 0x004c || vendor.unsignedIntValue == 0x05ac) {
        static NSMutableDictionary *cache; if (!cache) cache = [NSMutableDictionary dictionary];
        NSString *type = @{@0x2002:@"com.apple.airpods", @0x200f:@"com.apple.airpods-gen2", @0x2013:@"com.apple.airpods-gen3", @0x2019:@"com.apple.airpods-gen4", @0x201b:@"com.apple.airpods-gen4", @0x2036:@"com.apple.airpods-gen5", @0x2037:@"com.apple.airpods-gen5", @0x2030:@"com.apple.airpods-gen5", @0x2032:@"com.apple.airpods-gen5", @0x200e:@"com.apple.airpods-pro", @0x2014:@"com.apple.airpods-pro-gen2", @0x2024:@"com.apple.airpods-pro-gen2-2023", @0x2027:@"com.apple.airpods-pro-2025", @0x200a:@"com.apple.airpods-max", @0x201f:@"com.apple.airpods-max-2024", @0x202d:@"com.apple.airpods-max-2"}[product];
        if (type) {
            if (!cache[type]) {
                NSString *resources = @"/System/Library/PrivateFrameworks/CoreBluetoothUI.framework/Versions/A/Resources";
                static NSMutableDictionary *assets;
                if (!assets) {
                    assets = [[NSDictionary dictionaryWithContentsOfFile:[resources stringByAppendingPathComponent:@"AssetPaths.plist"]] mutableCopy] ?: [NSMutableDictionary dictionary];
                    NSArray *files = [[[NSFileManager defaultManager] contentsOfDirectoryAtPath:resources error:nil] sortedArrayUsingSelector:@selector(compare:)];
                    for (NSString *file in files) if ([file hasPrefix:@"AssetPaths-"] && [file hasSuffix:@".plist"]) {
                        NSDictionary *extra = [NSDictionary dictionaryWithContentsOfFile:[resources stringByAppendingPathComponent:file]];
                        if (extra) [assets addEntriesFromDictionary:extra];
                    }
                }
                NSDictionary *asset = assets[[NSString stringWithFormat:@"0x%04X", product.unsignedIntValue]];
                NSString *file = [asset[@"ImageName"] isKindOfClass:[NSString class]] ? asset[@"ImageName"] : nil;
                NSImage *icon = file ? [[NSImage alloc] initWithContentsOfFile:[resources stringByAppendingPathComponent:file.lastPathComponent]] : nil;
                // Render a transparent OS product asset, never a rounded document icon.
                // If this OS predates the model, the renderer uses its vector fallback.
                if (icon) {
                    NSImage *scaled = [[NSImage alloc] initWithSize:NSMakeSize(128, 128)];
                    [scaled lockFocus]; [icon drawInRect:NSMakeRect(0,0,128,128) fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1]; [scaled unlockFocus];
                    NSBitmapImageRep *bitmap = [NSBitmapImageRep imageRepWithData:scaled.TIFFRepresentation];
                    NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                    if (png) cache[type] = [@"data:image/png;base64," stringByAppendingString:[png base64EncodedStringWithOptions:0]];
                }
            }
            if (cache[type]) result[@"artwork"] = cache[type];
        }
    }
    return result;
}
- (void)failWrites:(NSString *)message {
    NSArray *pending = self.writes.allValues; [self.writes removeAllObjects];
    for (NSDictionary *write in pending) { RetainBriefly(write[@"data"]); [self fail:write[@"request"] message:message]; }
}
- (void)close {
    self.generation++;
    self.sdpPending = NO; self.channelFlowStarted = NO; self.openAttempts = 0;
    if (self.connectRequest) { [self fail:self.connectRequest message:@"Connection cancelled."]; self.connectRequest = nil; }
    [self failWrites:@"Headphone settings are not connected."];
    IOBluetoothRFCOMMChannel *old = self.channel; self.channel = nil;
    [old setDelegate:nil]; [old closeChannel];
}
// Entry point once the baseband link is up: SDP query (completion-driven), then open RFCOMM.
- (void)openSettingsChannel {
    if (!self.connectRequest || self.channelFlowStarted) return;
    self.channelFlowStarted = YES; self.openAttempts = 0;
    self.sdpPending = YES;
    NSUInteger generation = self.generation;
    IOReturn status = [self.device performSDPQuery:self];
    if (status) {
        self.sdpPending = NO;
        if (self.serviceUuid) {
            [self fail:self.connectRequest message:@"Could not discover Sony controls. Close Sony Sound Connect on your phone and reconnect."]; self.connectRequest = nil;
        } else [self openResolvedSettingsChannel]; // Cached records are usually fine for the fixed Bose channel.
        return;
    }
    if (!self.serviceUuid) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 6 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            if (self.generation != generation || !self.connectRequest || !self.sdpPending) return;
            self.sdpPending = NO; [self openResolvedSettingsChannel];
        });
    }
}
- (void)sdpQueryComplete:(IOBluetoothDevice *)device status:(IOReturn)status {
    if (device != self.device || !self.connectRequest || !self.sdpPending) return;
    self.sdpPending = NO;
    if (!status || !self.serviceUuid) [self openResolvedSettingsChannel]; // Bose: attempt channel 8 even if SDP failed.
    else { [self fail:self.connectRequest message:@"Sony service discovery failed. Reconnect the headphones and close Sony Sound Connect on your phone."]; self.connectRequest = nil; }
}
// Retry shortly after a busy/not-yet-released RFCOMM open; bounded by the overall connect timeout.
- (BOOL)scheduleOpenRetry {
    if (!self.connectRequest || self.openAttempts >= 4) return NO;
    NSUInteger attempt = ++self.openAttempts, generation = self.generation;
    int64_t delay = (300 + 100 * (int64_t)MIN(attempt - 1, 2)) * NSEC_PER_MSEC;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delay), dispatch_get_main_queue(), ^{
        if (self.generation != generation || !self.connectRequest) return;
        [self openResolvedSettingsChannel];
    });
    return YES;
}
- (void)openResolvedSettingsChannel {
        if (!self.connectRequest) return;
        if (self.existingOnly && !self.device.isConnected) {
            [self fail:self.connectRequest message:@"The headphones disconnected before controls could be attached."]; self.connectRequest = nil; return;
        }
        BluetoothRFCOMMChannelID channelID = 8;
        if (self.serviceUuid) {
            uuid_t bytes; [[[NSUUID alloc] initWithUUIDString:self.serviceUuid] getUUIDBytes:bytes];
            IOBluetoothSDPServiceRecord *record = [self.device getServiceRecordForUUID:[IOBluetoothSDPUUID uuidWithBytes:bytes length:16]];
            if (!record || [record getRFCOMMChannelID:&channelID] != kIOReturnSuccess || !channelID) {
                [self fail:self.connectRequest message:@"Sony controls are unavailable. Close Sony Sound Connect on your phone and reconnect the headphones."]; self.connectRequest = nil; return;
            }
        }
        IOBluetoothRFCOMMChannel *opened = nil;
        IOReturn status = [self.device openRFCOMMChannelAsync:&opened withChannelID:channelID delegate:self];
        if (status) {
            if (IsBusyStatus(status) && [self scheduleOpenRetry]) return;
            [self fail:self.connectRequest message:[NSString stringWithFormat:@"Could not open headphone settings (status %d). Close the headphone app on your phone, check Bluetooth permission, and retry.", status]];
            self.connectRequest = nil;
        } else self.channel = opened;
}
- (void)connectionComplete:(IOBluetoothDevice *)device status:(IOReturn)status {
    // Pending reconnectAudio requests for this device.
    NSString *key = Key(device.addressString);
    NSMutableArray<NSNumber *> *pending = self.reconnects[key];
    if (pending) {
        [self.reconnects removeObjectForKey:key];
        BOOL ok = status == kIOReturnSuccess || device.isConnected;
        for (NSNumber *request in pending) {
            if (ok) [self finish:request result:@{}];
            else [self fail:request message:[NSString stringWithFormat:@"Could not reconnect headphones (status %d).", status]];
        }
    }
    if (device != self.device || !self.connectRequest) return;
    if (status == kIOReturnSuccess || device.isConnected) [self openSettingsChannel];
    else {
        [self fail:self.connectRequest message:[NSString stringWithFormat:@"QC45 is not reachable (status %d). Turn it on, keep it nearby, and free a multipoint slot if two other devices are connected.", status]];
        self.connectRequest = nil;
    }
}
- (void)handle:(NSDictionary *)request {
    NSNumber *requestID = request[@"id"]; NSString *method = request[@"method"];
    if (![requestID isKindOfClass:[NSNumber class]] || ![method isKindOfClass:[NSString class]]) return;
    @try {
        if ([method isEqualToString:@"list"]) {
            NSMutableArray *list = [NSMutableArray array];
            for (IOBluetoothDevice *device in [IOBluetoothDevice pairedDevices]) {
                NSString *name = device.name.lowercaseString ?: @"";
                if (((device.classOfDevice >> 8) & 0x1f) == 4 || [name containsString:@"bose"] || [name containsString:@"ghost"] || [name containsString:@"airpods"]) [list addObject:[self metadata:device]];
            }
            [self finish:requestID result:list];
        } else if ([method isEqualToString:@"connect"]) {
            NSString *service = [request[@"serviceUuid"] isKindOfClass:[NSString class]] ? [request[@"serviceUuid"] lowercaseString] : nil;
            BOOL sonyService = [@[@"96cc203e-5068-46ad-b32d-e316f5e069ba", @"956c7b26-d49a-4ba8-b03f-b17d393cb6e2"] containsObject:service ?: @""];
            if (![request[@"address"] isKindOfClass:[NSString class]] || (service ? !sonyService : [request[@"channel"] intValue] != 8)) @throw Failure(@"Invalid headphone connection request.");
            [self close]; self.device = [self find:request[@"address"]]; self.existingOnly = [request[@"existingOnly"] boolValue];
            self.serviceUuid = service;
            if (self.existingOnly && !self.device.isConnected) @throw Failure(@"The existing headphone connection is no longer available.");
            self.connectRequest = requestID;
            NSUInteger generation = self.generation;
            if (self.device.isConnected) [self openSettingsChannel];
            else {
                IOReturn status = [self.device openConnection:self];
                if (status && !self.device.isConnected) {
                    [self fail:self.connectRequest message:[NSString stringWithFormat:@"Could not start the QC45 connection (status %d). Check Bluetooth access and make sure the headphones are on.", status]];
                    self.connectRequest = nil;
                } else if (status) [self openSettingsChannel];
            }
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 18 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                if (self.generation != generation || !self.connectRequest) return;
                [self fail:self.connectRequest message:@"Connection timed out. Turn your QC45 on, check Bluetooth permission, and disconnect another device if both slots are occupied."];
                self.connectRequest = nil; [self close];
            });
        } else if ([method isEqualToString:@"write"]) {
            NSString *hex = request[@"hex"];
            if (!self.channel.isOpen || ![hex isKindOfClass:[NSString class]] || hex.length % 2 || hex.length > 518) @throw Failure(@"Headphone settings are not connected.");
            NSMutableData *bytes = [NSMutableData data];
            for (NSUInteger i = 0; i < hex.length; i += 2) {
                unsigned int value = 0; NSScanner *scanner = [NSScanner scannerWithString:[hex substringWithRange:NSMakeRange(i, 2)]];
                if (![scanner scanHexInt:&value] || !scanner.isAtEnd) @throw Failure(@"Invalid headphone packet.");
                uint8_t byte = (uint8_t)value; [bytes appendBytes:&byte length:1];
            }
            UInt16 mtu = [self.channel getMTU]; if (!mtu) mtu = 127;
            NSUInteger chunks = (bytes.length + mtu - 1) / mtu;
            if (!chunks) { [self finish:requestID result:@{}]; return; }
            NSUInteger token = ++self.writeCounter;
            NSMutableDictionary *write = [@{ @"request": requestID, @"data": bytes, @"remaining": @(chunks) } mutableCopy];
            self.writes[@(token)] = write;
            uint8_t *base = bytes.mutableBytes;
            for (NSUInteger offset = 0; offset < bytes.length; offset += mtu) {
                UInt16 size = (UInt16)MIN((NSUInteger)mtu, bytes.length - offset);
                IOReturn status = [self.channel writeAsync:base + offset length:size refcon:(void *)(uintptr_t)token];
                if (status) {
                    [self.writes removeObjectForKey:@(token)]; RetainBriefly(bytes);
                    @throw Failure([NSString stringWithFormat:@"Could not send headphone setting (status %d).", status]);
                }
            }
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                if (self.writes[@(token)] != write) return;
                [self.writes removeObjectForKey:@(token)]; RetainBriefly(bytes);
                [self fail:requestID message:@"Could not send headphone setting (timed out)."];
            });
        } else if ([method isEqualToString:@"adapter"]) { [self finish:requestID result:AdapterState()];
        } else if ([method isEqualToString:@"close"]) { [self close]; [self finish:requestID result:@{}];
        } else if ([method isEqualToString:@"disconnect"]) {
            IOBluetoothDevice *device = [self find:request[@"address"]]; [self close];
            Check([device closeConnection], @"Could not disconnect headphones"); [self finish:requestID result:@{}];
        } else if ([method isEqualToString:@"reconnectAudio"]) {
            IOBluetoothDevice *device = [self find:request[@"address"]];
            if (device.isConnected) { [self finish:requestID result:@{}]; return; }
            NSString *key = Key(device.addressString);
            NSMutableArray<NSNumber *> *pending = self.reconnects[key];
            if (pending) { [pending addObject:requestID]; return; }
            pending = [NSMutableArray arrayWithObject:requestID]; self.reconnects[key] = pending;
            IOReturn status = [device openConnection:self];
            if (status) {
                [self.reconnects removeObjectForKey:key];
                if (device.isConnected) [self finish:requestID result:@{}];
                else @throw Failure([NSString stringWithFormat:@"Could not reconnect headphones (status %d).", status]);
                return;
            }
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                if (self.reconnects[key] != pending) return;
                [self.reconnects removeObjectForKey:key];
                for (NSNumber *request in pending) {
                    if (device.isConnected) [self finish:request result:@{}];
                    else [self fail:request message:@"Could not reconnect headphones (timed out)."];
                }
            });
        } else if ([method isEqualToString:@"audioStatus"] || [method isEqualToString:@"selectOutput"] || [method isEqualToString:@"volume"]) {
            IOBluetoothDevice *device = [self find:request[@"address"]];
            [self finish:requestID result:Audio(device.addressString, device.name, [method isEqualToString:@"selectOutput"], [method isEqualToString:@"volume"] ? request[@"value"] : nil)];
        } else @throw Failure(@"Unknown Bluetooth operation.");
    } @catch (NSException *exception) { [self fail:requestID message:exception.reason]; }
}
- (void)rfcommChannelOpenComplete:(IOBluetoothRFCOMMChannel *)opened status:(IOReturn)status {
    if (!self.connectRequest || self.channel != opened) { [opened setDelegate:nil]; [opened closeChannel]; return; }
    if (status) {
        self.channel = nil;
        BOOL fatal = status == kIOReturnNotPermitted || status == kIOReturnNotPrivileged || status == kIOReturnUnsupported;
        if (!fatal && [self scheduleOpenRetry]) { [opened setDelegate:nil]; [opened closeChannel]; return; }
        NSNumber *requestID = self.connectRequest; self.connectRequest = nil;
        [self fail:requestID message:[NSString stringWithFormat:@"Could not connect to headphone settings (status %d). Make sure the headphones are on and close the headphone app on your phone.", status]];
        return;
    }
    NSNumber *requestID = self.connectRequest; self.connectRequest = nil;
    NSMutableDictionary *metadata = [[self metadata:self.device] mutableCopy];
    NSString *local = [[IOBluetoothHostController defaultController] addressAsString];
    if (local) metadata[@"localAddress"] = local;
    [self finish:requestID result:metadata];
}
- (void)rfcommChannelWriteComplete:(IOBluetoothRFCOMMChannel *)source refcon:(void *)refcon status:(IOReturn)status {
    NSNumber *token = @((NSUInteger)(uintptr_t)refcon);
    NSMutableDictionary *write = self.writes[token];
    if (!write) return;
    if (status) {
        [self.writes removeObjectForKey:token]; RetainBriefly(write[@"data"]);
        [self fail:write[@"request"] message:[NSString stringWithFormat:@"Could not send headphone setting (status %d).", status]];
        return;
    }
    NSUInteger remaining = [write[@"remaining"] unsignedIntegerValue] - 1;
    if (remaining) { write[@"remaining"] = @(remaining); return; }
    [self.writes removeObjectForKey:token];
    [self finish:write[@"request"] result:@{}];
}
- (void)rfcommChannelData:(IOBluetoothRFCOMMChannel *)source data:(void *)pointer length:(size_t)length {
    if (source != self.channel || !length || length > 4096) return;
    uint8_t *bytes = pointer; NSMutableString *hex = [NSMutableString stringWithCapacity:length * 2];
    for (size_t i = 0; i < length; i++) [hex appendFormat:@"%02x", bytes[i]];
    Emit(@{ @"event": @"data", @"hex": hex });
}
- (void)rfcommChannelClosed:(IOBluetoothRFCOMMChannel *)source {
    if (source != self.channel) return;
    self.channel = nil; [self failWrites:@"Headphone settings are not connected."]; Emit(@{ @"event": @"disconnected" });
}
@end

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    @autoreleasepool {
        BluetoothHelper *helper = [BluetoothHelper new];
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            char *line = NULL; size_t capacity = 0; ssize_t length;
            while ((length = getline(&line, &capacity, stdin)) >= 0) {
                @autoreleasepool {
                    if (length > 8192) continue;
                    NSData *data = [NSData dataWithBytes:line length:length];
                    NSDictionary *request = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
                    if ([request isKindOfClass:[NSDictionary class]]) dispatch_async(dispatch_get_main_queue(), ^{ [helper handle:request]; });
                }
            }
            free(line); dispatch_async(dispatch_get_main_queue(), ^{ [helper close]; exit(0); });
        });
        // Push Bluetooth power changes as they happen, so the app never waits for a poll.
        __block NSDictionary *lastAdapter = AdapterState();
        [NSTimer scheduledTimerWithTimeInterval:1.0 repeats:YES block:^(NSTimer *timer) {
            NSDictionary *adapter = AdapterState();
            if ([adapter isEqualToDictionary:lastAdapter]) return;
            lastAdapter = adapter;
            NSMutableDictionary *event = [adapter mutableCopy]; event[@"event"] = @"adapter";
            Emit(event);
        }];
        [[NSRunLoop mainRunLoop] run];
    }
    return 0;
}
