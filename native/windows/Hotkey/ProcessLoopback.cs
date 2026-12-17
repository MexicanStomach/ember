using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

// `loopback-capture --pids <pid,...> [--rate 48000] [--seconds N]`: captures only the audio that the
// given processes (and their children) play, through WASAPI process loopback (Windows 10 build 20348+).
// Each pid gets its own capture; they are mixed to mono float32 and written to stdout as frames:
// "EMLP", uint32 sample count (little-endian), then that many float32 samples. Status goes to stderr
// as JSON lines: started, error (one pid failed), failed (nothing could start; exit code 2 or 3).
internal static class ProcessLoopback
{
    const int MinimumBuild = 20348;
    const string ProcessLoopbackDevice = "VAD\\Process_Loopback";
    const uint AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
    const uint AUDCLNT_STREAMFLAGS_EVENTCALLBACK = 0x00040000;
    const uint AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM = 0x80000000;
    const uint AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY = 0x08000000;
    const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x2;
    const ushort VT_BLOB = 65;
    static readonly Guid IID_IAudioClient = new("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    static readonly Guid IID_IAudioCaptureClient = new("C8ADBD64-E71E-48a0-A4DE-185C395CD317");

    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceAsyncOperation
    {
        void GetActivateResult(out int activateResult, [MarshalAs(UnmanagedType.IUnknown)] out object? activatedInterface);
    }

    [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceCompletionHandler
    {
        void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation);
    }

    // Activation calls the completion handler from a worker thread; without IAgileObject it fails.
    [ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAgileObject { }

    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, uint streamFlags, long bufferDuration, long periodicity, nint format, nint sessionGuid);
        [PreserveSig] int GetBufferSize(out uint frames);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint frames);
        [PreserveSig] int IsFormatSupported(int shareMode, nint format, out nint closest);
        [PreserveSig] int GetMixFormat(out nint format);
        [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(nint handle);
        [PreserveSig] int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object? service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out nint data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
        [PreserveSig] int ReleaseBuffer(uint frames);
        [PreserveSig] int GetNextPacketSize(out uint frames);
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ActivationParams
    {
        public int activationType; // AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1
        public uint targetProcessId;
        public int processLoopbackMode; // PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0
    }

    [StructLayout(LayoutKind.Explicit)]
    struct BlobPropVariant
    {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(8)] public uint cbSize;
        [FieldOffset(16)] public nint pBlobData; // BLOB's pointer sits after cbSize and padding on 64-bit Windows.
    }

    [StructLayout(LayoutKind.Sequential)]
    struct WaveFormatEx
    {
        public ushort formatTag, channels;
        public uint samplesPerSec, avgBytesPerSec;
        public ushort blockAlign, bitsPerSample, cbSize;
    }

    [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
    static extern void ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
        nint activationParams,
        IActivateAudioInterfaceCompletionHandler completionHandler,
        out IActivateAudioInterfaceAsyncOperation operation);

    sealed class CompletionHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        readonly object gate = new();
        bool abandoned;
        public readonly ManualResetEventSlim Done = new(false);
        public int Result = unchecked((int)0x80004005);
        public object? Client;
        public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation)
        {
            try {
                operation.GetActivateResult(out var hr, out var client);
                lock (gate) {
                    // The caller gave up waiting: release the late client instead of leaking it.
                    if (abandoned) { if (client is not null) Marshal.ReleaseComObject(client); return; }
                    Result = hr;
                    Client = client;
                }
            } catch (Exception error) { Result = error.HResult; }
            finally { Done.Set(); }
        }
        // Called after a timed-out wait. Returns a client that arrived in the meantime (to release).
        public object? Abandon()
        {
            lock (gate) {
                abandoned = true;
                var client = Client;
                Client = null;
                return client;
            }
        }
    }

    // One process's captured audio, already mono, waiting for the mixer.
    sealed class Source(uint pid)
    {
        public readonly uint Pid = pid;
        public readonly object Gate = new();
        public float[] Buffer = new float[48000];
        public int Count;
        public long LastDataAt = long.MinValue / 2;
        // Started and Cancelled are decided once, under Gate: whichever comes first wins, so a capture
        // that the main thread gave up on (activation timed out) exits as soon as it notices.
        bool started, cancelled;
        public bool Cancelled { get { lock (Gate) return cancelled; } }
        public bool Started { get { lock (Gate) return started; } }
        public bool MarkStarted() { lock (Gate) { if (cancelled) return false; started = true; return true; } }
        public bool Cancel() { lock (Gate) { if (started) return false; cancelled = true; return true; } }
        public void Append(ReadOnlySpan<float> samples, int cap, long now)
        {
            lock (Gate) {
                if (Count + samples.Length > Buffer.Length) Array.Resize(ref Buffer, Math.Max(Buffer.Length * 2, Count + samples.Length));
                samples.CopyTo(Buffer.AsSpan(Count));
                Count += samples.Length;
                // Never hold more than the cap: drop the oldest audio rather than drift behind.
                if (Count > cap) { Buffer.AsSpan(Count - cap, cap).CopyTo(Buffer); Count = cap; }
                LastDataAt = now;
            }
        }
        public void Take(Span<float> mix, out bool live, long now, long liveWindow)
        {
            lock (Gate) {
                var n = Math.Min(Count, mix.Length);
                for (var i = 0; i < n; i++) mix[i] += Buffer[i];
                Buffer.AsSpan(n, Count - n).CopyTo(Buffer);
                Count -= n;
                live = now - LastDataAt <= liveWindow;
            }
        }
        public int Available { get { lock (Gate) return Count; } }
        public bool LiveAt(long now, long window) { lock (Gate) return now - LastDataAt <= window; }
    }

    static readonly object ErrorGate = new();
    static void Status(object value)
    {
        lock (ErrorGate) { Console.Error.WriteLine(JsonSerializer.Serialize(value)); Console.Error.Flush(); }
    }
    static string Hex(int hr) => "0x" + hr.ToString("X8");

    static bool Supported() => Environment.OSVersion.Version.Major > 10 || (Environment.OSVersion.Version.Major == 10 && Environment.OSVersion.Version.Build >= MinimumBuild);

    public static int Run(string[] args)
    {
        var pids = new List<uint>();
        var rate = 48000;
        double seconds = 0;
        for (var i = 1; i < args.Length; i++) {
            var value = i + 1 < args.Length ? args[i + 1] : "";
            if (args[i] == "--pids") { foreach (var part in value.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)) if (uint.TryParse(part, out var pid) && pid > 0 && !pids.Contains(pid)) pids.Add(pid); i++; }
            else if (args[i] == "--rate") { if (!int.TryParse(value, out rate) || rate < 8000 || rate > 192000) throw new ArgumentException("--rate must be between 8000 and 192000."); i++; }
            else if (args[i] == "--seconds") { if (!double.TryParse(value, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out seconds)) throw new ArgumentException("--seconds must be a number."); i++; }
            else throw new ArgumentException("Expected loopback-capture --pids <pid,...> [--rate 48000] [--seconds N].");
        }
        if (pids.Count == 0) throw new ArgumentException("Expected loopback-capture --pids <pid,...>.");
        if (!Supported()) {
            Status(new { type = "failed", reason = "os", build = Environment.OSVersion.Version.Build, message = $"Process loopback needs Windows build {MinimumBuild} or later." });
            return 3;
        }

        var stop = new ManualResetEventSlim(false);
        var sources = new List<Source>();
        var started = new List<uint>();
        var threads = new List<Thread>();
        var cap = rate / 5; // 200 ms
        var clock = Stopwatch.StartNew();
        foreach (var pid in pids) {
            var source = new Source(pid);
            var ready = new ManualResetEventSlim(false);
            var thread = new Thread(() => {
                try { Capture(source, rate, cap, clock, stop, () => { if (!source.MarkStarted()) return false; ready.Set(); return true; }); }
                catch (Exception error) { if (!source.Cancelled) Status(new { type = "error", pid, message = error.Message, hr = Hex(error.HResult) }); }
                finally { ready.Set(); }
            }) { IsBackground = true, Name = $"Ember loopback {pid}" };
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
            // Timed out: cancel the source so a late activation stops its client, releases its COM
            // objects and exits instead of capturing into a buffer nobody reads. If it started just
            // as the wait ended, Cancel() loses the race and the source is used after all.
            if (!ready.Wait(6000) && source.Cancel()) Status(new { type = "error", pid, message = "Activation timed out." });
            else if (source.Started) { sources.Add(source); started.Add(pid); threads.Add(thread); }
        }
        if (sources.Count == 0) {
            Status(new { type = "failed", reason = "activation", message = "Process loopback could not start for any target process." });
            return 2;
        }
        Status(new { type = "started", pids = started, rate, channels = 1, format = "float32" });

        using var stdout = Console.OpenStandardOutput();
        var frame = new float[rate]; // up to one second per frame
        var bytes = new byte[8 + frame.Length * 4];
        Encoding.ASCII.GetBytes("EMLP", 0, 4, bytes, 0);
        var tick = rate / 100; // 10 ms
        var liveWindow = Stopwatch.Frequency / 10; // a source that delivered in the last 100 ms paces the output
        var lastEmit = clock.ElapsedTicks;
        double owed = 0;
        try {
            while (!stop.IsSet) {
                Thread.Sleep(10);
                var now = clock.ElapsedTicks;
                if (seconds > 0 && now >= (long)(seconds * Stopwatch.Frequency)) break;
                int count;
                var anyLive = sources.Any(source => source.LiveAt(now, liveWindow));
                if (anyLive) {
                    // Follow the audio clock: emit what the fullest live source has; others pad with silence.
                    count = sources.Where(source => source.LiveAt(now, liveWindow)).Max(source => source.Available);
                    owed = 0;
                } else {
                    // Nothing is arriving (no process is playing): keep a steady stream of silence.
                    owed += (now - lastEmit) * (double)rate / Stopwatch.Frequency;
                    count = (int)owed / tick * tick;
                    owed -= count;
                }
                lastEmit = now;
                count = Math.Min(count, frame.Length);
                if (count <= 0) continue;
                var mix = frame.AsSpan(0, count);
                mix.Clear();
                foreach (var source in sources) source.Take(mix, out _, now, liveWindow);
                if (sources.Count > 1) for (var i = 0; i < count; i++) mix[i] = Math.Clamp(mix[i], -1f, 1f);
                BitConverter.TryWriteBytes(bytes.AsSpan(4, 4), (uint)count);
                MemoryMarshal.AsBytes(mix).CopyTo(bytes.AsSpan(8));
                stdout.Write(bytes, 0, 8 + count * 4);
                stdout.Flush();
            }
        } catch (IOException) { } // Ember closed the pipe.
        stop.Set();
        foreach (var thread in threads) thread.Join(1000);
        return 0;
    }

    static void Check(int hr, string what)
    {
        if (hr < 0) throw new COMException($"{what} failed ({Hex(hr)}).", hr);
    }

    static object Activate(uint pid)
    {
        var parameters = new ActivationParams { activationType = 1, targetProcessId = pid, processLoopbackMode = 0 };
        var paramsPtr = Marshal.AllocHGlobal(Marshal.SizeOf<ActivationParams>());
        var variantPtr = Marshal.AllocHGlobal(Marshal.SizeOf<BlobPropVariant>());
        try {
            Marshal.StructureToPtr(parameters, paramsPtr, false);
            Marshal.StructureToPtr(new BlobPropVariant { vt = VT_BLOB, cbSize = (uint)Marshal.SizeOf<ActivationParams>(), pBlobData = paramsPtr }, variantPtr, false);
            var handler = new CompletionHandler();
            ActivateAudioInterfaceAsync(ProcessLoopbackDevice, IID_IAudioClient, variantPtr, handler, out var operation);
            if (!handler.Done.Wait(5000)) {
                if (handler.Abandon() is { } late) Marshal.ReleaseComObject(late);
                throw new TimeoutException("Process loopback activation timed out.");
            }
            GC.KeepAlive(operation);
            Check(handler.Result, "Process loopback activation");
            return handler.Client ?? throw new COMException("Process loopback activation returned no client.");
        } finally {
            Marshal.FreeHGlobal(variantPtr);
            Marshal.FreeHGlobal(paramsPtr);
        }
    }

    // Initializes one client in the format given (float32 or int16 stereo at the rate asked for).
    static int Initialize(IAudioClient client, int rate, bool useFloat)
    {
        var format = new WaveFormatEx {
            formatTag = (ushort)(useFloat ? 3 : 1), channels = 2, samplesPerSec = (uint)rate,
            bitsPerSample = (ushort)(useFloat ? 32 : 16),
        };
        format.blockAlign = (ushort)(format.channels * format.bitsPerSample / 8);
        format.avgBytesPerSec = format.samplesPerSec * format.blockAlign;
        var formatPtr = Marshal.AllocHGlobal(Marshal.SizeOf<WaveFormatEx>());
        try {
            Marshal.StructureToPtr(format, formatPtr, false);
            return client.Initialize(0, AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, 2_000_000, 0, formatPtr, 0);
        } finally { Marshal.FreeHGlobal(formatPtr); }
    }

    static unsafe void Capture(Source source, int rate, int cap, Stopwatch clock, ManualResetEventSlim stop, Func<bool> started)
    {
        object? activated = null;
        IAudioCaptureClient? capture = null;
        IAudioClient? client = null;
        var running = false;
        try {
            activated = Activate(source.Pid);
            if (source.Cancelled) return;
            client = (IAudioClient)activated;
            var useFloat = true;
            var hr = Initialize(client, rate, true);
            if (hr < 0) {
                // A client can only be initialized once: activate again for the 16-bit attempt.
                Marshal.ReleaseComObject(activated);
                activated = null;
                client = null;
                activated = Activate(source.Pid);
                if (source.Cancelled) return;
                client = (IAudioClient)activated;
                useFloat = false;
                Check(Initialize(client, rate, false), "IAudioClient.Initialize");
            }
            using var ready = new AutoResetEvent(false);
            Check(client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle()), "IAudioClient.SetEventHandle");
            var iid = IID_IAudioCaptureClient;
            Check(client.GetService(ref iid, out var service), "IAudioClient.GetService");
            capture = (IAudioCaptureClient)service!;
            if (source.Cancelled) return;
            Check(client.Start(), "IAudioClient.Start");
            running = true;
            if (!started()) return; // the main thread gave up on this source while it was starting
            var mono = new float[rate];
            while (!stop.IsSet) {
                ready.WaitOne(100);
                for (;;) {
                    Check(capture.GetNextPacketSize(out var packet), "GetNextPacketSize");
                    if (packet == 0) break;
                    Check(capture.GetBuffer(out var data, out var frames, out var flags, out _, out _), "GetBuffer");
                    var n = (int)Math.Min(frames, (uint)mono.Length);
                    if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || data == 0) Array.Clear(mono, 0, n);
                    else if (useFloat) {
                        var samples = (float*)data;
                        for (var i = 0; i < n; i++) mono[i] = (samples[2 * i] + samples[2 * i + 1]) * 0.5f;
                    } else {
                        var samples = (short*)data;
                        for (var i = 0; i < n; i++) mono[i] = (samples[2 * i] + samples[2 * i + 1]) / 65536f;
                    }
                    Check(capture.ReleaseBuffer(frames), "ReleaseBuffer");
                    source.Append(mono.AsSpan(0, n), cap, clock.ElapsedTicks);
                }
            }
        } finally {
            if (running) client?.Stop();
            if (capture is not null) Marshal.ReleaseComObject(capture);
            if (activated is not null) Marshal.ReleaseComObject(activated);
        }
    }
}
