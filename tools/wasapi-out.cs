using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// Self-contained WASAPI shared-mode renderer for moss-live-bili.
// Uses raw COM vtables (no RCW) so it works with .NET Framework 4 csc.
// Reads 48 kHz mono S16LE PCM from stdin and writes it to a named render endpoint.
internal static class Program
{
    const int eRender = 0, eCapture = 1, eConsole = 0;
    const int DEVICE_STATE_ACTIVE = 0x1;
    const uint CLSCTX_ALL = 23;
    const uint STGM_READ = 0;
    const uint AUDCLNT_SHAREMODE_SHARED = 0;
    const uint FLAG_AUTOCONVERT = 0x80000000u;
    const uint FLAG_SRC_QUALITY = 0x08000000u;
    const ushort WAVE_FORMAT_PCM = 1;
    const int S_OK = 0;

    static readonly Guid CLSID_MMDeviceEnumerator = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
    static readonly Guid IID_IMMDeviceEnumerator = new Guid("A95664D2-9614-4F35-A746-DE8DB63617E6");
    static readonly Guid IID_IMMDeviceCollection = new Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387FC4");
    static readonly Guid IID_IMMDevice = new Guid("D666063F-1587-4E43-81F1-B948E807363F");
    static readonly Guid IID_IPropertyStore = new Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99");
    static readonly Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    static readonly Guid IID_IAudioRenderClient = new Guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2");
    static readonly Guid IID_IAudioMeterInformation = new Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064");
    static readonly Guid PKEY_Device_FriendlyName_Fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0");
    const uint PKEY_Device_FriendlyName_Pid = 14;

    [DllImport("ole32.dll")] static extern int CoInitializeEx(IntPtr pv, int coInit);
    [DllImport("ole32.dll")] static extern int CoCreateInstance(ref Guid clsid, IntPtr unk, uint ctx, ref Guid iid, out IntPtr ppv);
    [DllImport("ole32.dll")] static extern void CoTaskMemFree(IntPtr p);
    [DllImport("ole32.dll")] static extern int PropVariantClear(ref PROPVARIANT pvar);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int QIDel(IntPtr self, ref Guid iid, out IntPtr ppv);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int AddRefDel(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int EnumEndpointsDel(IntPtr self, int dataFlow, int stateMask, out IntPtr col);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetDefaultDel(IntPtr self, int dataFlow, int role, out IntPtr dev);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetCountDel(IntPtr self, out uint count);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int ItemDel(IntPtr self, uint index, out IntPtr dev);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int ActivateDel(IntPtr self, IntPtr iid, uint clsctx, IntPtr act, out IntPtr iface);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int OpenStoreDel(IntPtr self, uint access, out IntPtr store);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetIdDel(IntPtr self, out IntPtr id);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetValueDel(IntPtr self, ref PROPERTYKEY key, out PROPVARIANT pv);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int InitDel(IntPtr self, uint share, uint flags, long buf, long period, IntPtr format, IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetBufferSizeDel(IntPtr self, out uint frames);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetPaddingDel(IntPtr self, out uint padding);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetMixFormatDel(IntPtr self, out IntPtr fmt);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int VoidDel(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetServiceDel(IntPtr self, IntPtr iid, out IntPtr iface);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetBufDel(IntPtr self, uint frames, out IntPtr data);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int RelBufDel(IntPtr self, uint frames, uint flags);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetPeakDel(IntPtr self, out float peak);

    static IntPtr Slot(IntPtr obj, int index)
    {
        IntPtr vtbl = Marshal.ReadIntPtr(obj);
        return Marshal.ReadIntPtr(vtbl, index * IntPtr.Size);
    }
    static T Fn<T>(IntPtr obj, int index) where T : class
    {
        return (T)(object)Marshal.GetDelegateForFunctionPointer(Slot(obj, index), typeof(T));
    }
    static void Release(IntPtr obj)
    {
        if (obj == IntPtr.Zero) return;
        try { Fn<AddRefDel>(obj, 2)(obj); } catch { }
    }
    static IntPtr GuidPtr(Guid g)
    {
        IntPtr p = Marshal.AllocHGlobal(16);
        Marshal.Copy(g.ToByteArray(), 0, p, 16);
        return p;
    }

    static int Main(string[] args)
    {
        try
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            CoInitializeEx(IntPtr.Zero, 0);
            string device = "";
            int volume = 100;
            bool list = false, resolve = false, meter = false;
            double toneSec = 0;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--list") list = true;
                else if (a == "--resolve") resolve = true;
                else if (a == "--meter") meter = true;
                else if (a == "--device" && i + 1 < args.Length) device = args[++i];
                else if (a == "--volume" && i + 1 < args.Length) volume = Math.Max(0, Math.Min(100, int.Parse(args[++i])));
                else if (a == "--test-tone")
                {
                    toneSec = 1;
                    if (i + 1 < args.Length && !args[i + 1].StartsWith("-"))
                    {
                        double v;
                        if (double.TryParse(args[++i], out v)) toneSec = Math.Max(0.1, Math.Min(10, v));
                    }
                }
                else if (a == "--help" || a == "-h") { PrintHelp(); return 0; }
                else { Err("unknown arg: " + a); PrintHelp(); return 2; }
            }

            IntPtr enu = CreateEnumerator();
            var render = Enumerate(enu, eRender);
            var capture = Enumerate(enu, eCapture);
            Dev def = GetDefault(enu, eRender);

            if (list)
            {
                Console.WriteLine(ListJson(render, def));
                return 0;
            }

            var picked = Pick(render, device);
            if (picked.Id == null)
            {
                Err("device not found: " + (string.IsNullOrWhiteSpace(device) ? "CABLE Input (auto)" : device));
                Console.Error.WriteLine("INIT_FAIL reason=not_found query=" + Quote(device));
                return 2;
            }

            if (resolve)
            {
                Console.WriteLine(DevJson(picked, def.Id));
                return 0;
            }

            return Play(picked, def, render, capture, volume, toneSec, meter);
        }
        catch (Exception ex)
        {
            Err(ex.GetType().Name + ": " + ex.Message);
            Console.Error.WriteLine("INIT_FAIL reason=exception");
            return 3;
        }
    }

    static void PrintHelp()
    {
        Console.WriteLine("wasapi-out --list | --resolve [--device NAME] | [--device NAME] [--volume 0-100] [--meter] [--test-tone [SEC]]");
    }
    static void Err(string s) { Console.Error.WriteLine("[wasapi] " + s); }

    static IntPtr CreateEnumerator()
    {
        Guid clsid = CLSID_MMDeviceEnumerator;
        Guid iid = IID_IMMDeviceEnumerator;
        IntPtr p;
        int hr = CoCreateInstance(ref clsid, IntPtr.Zero, CLSCTX_ALL, ref iid, out p);
        if (hr != 0 || p == IntPtr.Zero) throw new COMException("CoCreateInstance MMDeviceEnumerator failed", hr);
        return p;
    }

    static List<Dev> Enumerate(IntPtr enu, int flow)
    {
        var list = new List<Dev>();
        IntPtr col;
        int hr = Fn<EnumEndpointsDel>(enu, 3)(enu, flow, DEVICE_STATE_ACTIVE, out col);
        if (hr != 0 || col == IntPtr.Zero) return list;
        uint count;
        Fn<GetCountDel>(col, 3)(col, out count);
        for (uint i = 0; i < count; i++)
        {
            IntPtr dev;
            Fn<ItemDel>(col, 4)(col, i, out dev);
            if (dev == IntPtr.Zero) continue;
            var d = ReadDev(dev);
            if (d.Id != null) list.Add(d);
        }
        Release(col);
        return list;
    }

    static Dev GetDefault(IntPtr enu, int flow)
    {
        var d = new Dev();
        IntPtr dev;
        int hr = Fn<GetDefaultDel>(enu, 4)(enu, flow, eConsole, out dev);
        if (hr != 0 || dev == IntPtr.Zero) return d;
        return ReadDev(dev);
    }

    static Dev ReadDev(IntPtr dev)
    {
        var d = new Dev();
        d.Ptr = dev;
        IntPtr pid;
        if (Fn<GetIdDel>(dev, 5)(dev, out pid) == 0 && pid != IntPtr.Zero)
        {
            d.Id = Marshal.PtrToStringUni(pid);
            CoTaskMemFree(pid);
        }
        IntPtr store;
        if (Fn<OpenStoreDel>(dev, 4)(dev, STGM_READ, out store) == 0 && store != IntPtr.Zero)
        {
            var key = new PROPERTYKEY();
            key.fmtid = PKEY_Device_FriendlyName_Fmtid;
            key.pid = PKEY_Device_FriendlyName_Pid;
            var pv = new PROPVARIANT();
            if (Fn<GetValueDel>(store, 5)(store, ref key, out pv) == 0)
            {
                if (pv.vt == 31 && pv.ptr != IntPtr.Zero) d.Name = Marshal.PtrToStringUni(pv.ptr);
                PropVariantClear(ref pv);
            }
            Release(store);
        }
        if (string.IsNullOrEmpty(d.Name)) d.Name = d.Id ?? "";
        return d;
    }

    internal static bool IsCableInput(string name)
    {
        string n = (name ?? "").ToLowerInvariant();
        if (n.IndexOf("cable input") < 0) return false;
        if (n.IndexOf("16ch") >= 0 || n.IndexOf("16 ch") >= 0) return false;
        if (n.IndexOf("output") >= 0) return false;
        return true;
    }
    static bool IsCableOutput(string name)
    {
        string n = (name ?? "").ToLowerInvariant();
        if (n.IndexOf("cable output") < 0) return false;
        if (n.IndexOf("16ch") >= 0 || n.IndexOf("16 ch") >= 0) return false;
        return true;
    }
    static Dev Pick(List<Dev> devices, string query)
    {
        string wanted = string.IsNullOrWhiteSpace(query) ? "CABLE Input" : query.Trim();
        string q = wanted.ToLowerInvariant();
        var cand = new List<Dev>();
        foreach (var d in devices)
        {
            string n = (d.Name ?? "").ToLowerInvariant();
            if (n.IndexOf(q) < 0) continue;
            if (q.IndexOf("16ch") < 0 && q.IndexOf("16 ch") < 0 && (n.IndexOf("16ch") >= 0 || n.IndexOf("16 ch") >= 0)) continue;
            if (q.IndexOf("output") < 0 && n.IndexOf("output") >= 0 && !IsCableInput(d.Name)) continue;
            cand.Add(d);
        }
        if (cand.Count == 0) return new Dev();
        cand.Sort((a, b) => Score(b, wanted).CompareTo(Score(a, wanted)));
        return cand[0];
    }
    static int Score(Dev d, string wanted)
    {
        string n = d.Name ?? "";
        if (n == wanted) return 1000;
        if (string.Equals(n, wanted, StringComparison.OrdinalIgnoreCase)) return 900;
        if (n.StartsWith(wanted, StringComparison.OrdinalIgnoreCase)) return 800;
        if (IsCableInput(n)) return 700;
        return 100;
    }
    static string Quote(string s)
    {
        return "\"" + (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    }
    static string ListJson(List<Dev> render, Dev def)
    {
        var sb = new StringBuilder();
        sb.Append("{\"ok\":true,\"defaultName\":").Append(Quote(def.Name ?? "")).Append(",\"defaultId\":").Append(Quote(def.Id ?? "")).Append(",\"devices\":[");
        for (int i = 0; i < render.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append(DevJson(render[i], def.Id));
        }
        sb.Append("]}");
        return sb.ToString();
    }
    static string DevJson(Dev d, string defaultId)
    {
        bool def = defaultId != null && defaultId == d.Id;
        return "{\"name\":" + Quote(d.Name) + ",\"id\":" + Quote(d.Id) + ",\"isDefault\":" + (def ? "true" : "false") + ",\"cableInput\":" + (IsCableInput(d.Name) ? "true" : "false") + "}";
    }


    struct WaveInfo
    {
        public ushort tag, channels, bits, blockAlign;
        public uint rate, avgBytes;
        public bool ieeeFloat;
        public int frameBytes;
    }

    static WaveInfo ReadWave(IntPtr p)
    {
        var w = new WaveInfo();
        if (p == IntPtr.Zero) return w;
        w.tag = (ushort)Marshal.ReadInt16(p, 0);
        w.channels = (ushort)Marshal.ReadInt16(p, 2);
        w.rate = (uint)Marshal.ReadInt32(p, 4);
        w.avgBytes = (uint)Marshal.ReadInt32(p, 8);
        w.blockAlign = (ushort)Marshal.ReadInt16(p, 12);
        w.bits = (ushort)Marshal.ReadInt16(p, 14);
        w.ieeeFloat = (w.tag == 3) || (w.tag == 0xFFFE && w.bits == 32);
        if (w.tag == 0xFFFE && Marshal.ReadInt16(p, 16) >= 22)
        {
            // WAVEFORMATEXTENSIBLE SubFormat at offset 24: first 2 bytes of GUID, 00000003 = IEEE float
            byte b0 = Marshal.ReadByte(p, 24);
            w.ieeeFloat = (b0 == 3);
        }
        w.frameBytes = w.blockAlign != 0 ? w.blockAlign : (w.channels * ((w.bits + 7) / 8));
        return w;
    }

    static IntPtr ActivateClient(IntPtr device)
    {
        IntPtr iid = GuidPtr(IID_IAudioClient);
        IntPtr client;
        int hr = Fn<ActivateDel>(device, 3)(device, iid, CLSCTX_ALL, IntPtr.Zero, out client);
        Marshal.FreeHGlobal(iid);
        if (hr != 0 || client == IntPtr.Zero) throw new COMException("Activate IAudioClient failed", hr);
        return client;
    }

    static int TryGetRender(IntPtr client, out IntPtr render)
    {
        IntPtr iid = GuidPtr(IID_IAudioRenderClient);
        int hr = Fn<GetServiceDel>(client, 14)(client, iid, out render);
        Marshal.FreeHGlobal(iid);
        return hr;
    }

    static int OpenClient(IntPtr device, out IntPtr client, out IntPtr render, out uint bufferFrames, out WaveInfo mix)
    {
        client = IntPtr.Zero; render = IntPtr.Zero; bufferFrames = 0; mix = new WaveInfo();
        long hns = 150 * 10000;

        // Path A: ask Windows to convert 48 kHz mono s16 into the mix format
        client = ActivateClient(device);
        var fmt = new WAVEFORMATEX();
        fmt.wFormatTag = WAVE_FORMAT_PCM; fmt.nChannels = 1; fmt.nSamplesPerSec = 48000;
        fmt.wBitsPerSample = 16; fmt.nBlockAlign = 2; fmt.nAvgBytesPerSec = 96000; fmt.cbSize = 0;
        IntPtr pFmt = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WAVEFORMATEX)));
        Marshal.StructureToPtr(fmt, pFmt, false);
        int hr = Fn<InitDel>(client, 3)(client, AUDCLNT_SHAREMODE_SHARED, FLAG_AUTOCONVERT | FLAG_SRC_QUALITY, hns, 0, pFmt, IntPtr.Zero);
        Marshal.FreeHGlobal(pFmt);
        if (hr == 0)
        {
            Fn<GetBufferSizeDel>(client, 4)(client, out bufferFrames);
            hr = TryGetRender(client, out render);
            if (hr == 0 && render != IntPtr.Zero)
            {
                mix.tag = 1; mix.channels = 1; mix.rate = 48000; mix.bits = 16; mix.blockAlign = 2; mix.frameBytes = 2; mix.ieeeFloat = false;
                Err("init path=autoconvert 48k mono s16 bufferFrames=" + bufferFrames);
                return 0;
            }
            Err("autoconvert GetService failed hr=0x" + hr.ToString("X") + ", trying mix format");
            Release(client); client = IntPtr.Zero; render = IntPtr.Zero;
        }
        else
        {
            Err("autoconvert Initialize failed hr=0x" + hr.ToString("X") + ", trying mix format");
            Release(client); client = IntPtr.Zero;
        }

        // Path B: initialize with the device mix format and convert in software
        client = ActivateClient(device);
        IntPtr pMix;
        hr = Fn<GetMixFormatDel>(client, 8)(client, out pMix);
        if (hr != 0 || pMix == IntPtr.Zero)
        {
            Err("GetMixFormat failed hr=0x" + hr.ToString("X"));
            return hr != 0 ? hr : -1;
        }
        mix = ReadWave(pMix);
        hr = Fn<InitDel>(client, 3)(client, AUDCLNT_SHAREMODE_SHARED, 0, hns, 0, pMix, IntPtr.Zero);
        CoTaskMemFree(pMix);
        if (hr != 0)
        {
            Err("Initialize(mix format) failed hr=0x" + hr.ToString("X"));
            return hr;
        }
        Fn<GetBufferSizeDel>(client, 4)(client, out bufferFrames);
        hr = TryGetRender(client, out render);
        if (hr != 0 || render == IntPtr.Zero)
        {
            Err("GetService IAudioRenderClient failed on mix format hr=0x" + hr.ToString("X"));
            return hr != 0 ? hr : -1;
        }
        Err("init path=mix rate=" + mix.rate + " ch=" + mix.channels + " bits=" + mix.bits + " float=" + mix.ieeeFloat + " bufferFrames=" + bufferFrames);
        return 0;
    }

    static void FillFromS16Mono48(byte[] srcS16, int srcBytes, byte[] dest, int destBytes, WaveInfo mix)
    {
        int srcFrames = srcBytes / 2;
        int dstFrames = mix.frameBytes > 0 ? destBytes / mix.frameBytes : 0;
        // dest is already sized for avail device frames; src may be shorter (pad silence — already zeroed by caller)
        for (int i = 0; i < dstFrames; i++)
        {
            int si = i;
            if (mix.rate != 48000 && mix.rate != 0)
            {
                si = (int)((long)i * 48000 / mix.rate);
            }
            short s = 0;
            if (si < srcFrames) s = (short)(srcS16[si * 2] | (srcS16[si * 2 + 1] << 8));
            int off = i * mix.frameBytes;
            if (mix.ieeeFloat)
            {
                float f = s / 32768f;
                byte[] fb = BitConverter.GetBytes(f);
                for (int ch = 0; ch < mix.channels; ch++)
                {
                    int p = off + ch * 4;
                    if (p + 3 < dest.Length) { dest[p] = fb[0]; dest[p + 1] = fb[1]; dest[p + 2] = fb[2]; dest[p + 3] = fb[3]; }
                }
            }
            else if (mix.bits == 16)
            {
                for (int ch = 0; ch < mix.channels; ch++)
                {
                    int p = off + ch * 2;
                    if (p + 1 < dest.Length) { dest[p] = (byte)(s & 0xFF); dest[p + 1] = (byte)((s >> 8) & 0xFF); }
                }
            }
        }
    }


        static int Play(Dev picked, Dev def, List<Dev> renderDevs, List<Dev> capture, int volume, double toneSec, bool meter)
    {
        IntPtr client, render;
        uint bufferFrames;
        WaveInfo mix;
        int hr = OpenClient(picked.Ptr, out client, out render, out bufferFrames, out mix);
        if (hr != 0)
        {
            Console.Error.WriteLine("INIT_FAIL reason=open_client hr=0x" + hr.ToString("X"));
            return 3;
        }

        IntPtr targetMeter = ActivateMeter(picked.Ptr);
        IntPtr cableOutMeter = IntPtr.Zero;
        string cableOutName = "";
        foreach (var c in capture)
        {
            if (IsCableOutput(c.Name)) { cableOutMeter = ActivateMeter(c.Ptr); cableOutName = c.Name; break; }
        }
        IntPtr speakerMeter = IntPtr.Zero;
        string speakerName = "";
        foreach (var rd in renderDevs)
        {
            if (rd.Id == picked.Id || IsCableInput(rd.Name)) continue;
            string n = (rd.Name ?? "").ToLowerInvariant();
            bool prefer = n.IndexOf("realtek") >= 0 || n.IndexOf("扬声器") >= 0 || n.IndexOf("speaker") >= 0;
            if (speakerMeter == IntPtr.Zero || prefer)
            {
                speakerMeter = ActivateMeter(rd.Ptr);
                speakerName = rd.Name;
                if (prefer) break;
            }
        }

        bool isDefault = def.Id != null && def.Id == picked.Id;
        Console.Error.WriteLine("INIT_OK device=" + Quote(picked.Name) + " id=" + Quote(picked.Id) + " isDefault=" + (isDefault ? "true" : "false") + " defaultDevice=" + Quote(def.Name ?? "") + " speakerDevice=" + Quote(speakerName) + " bufferFrames=" + bufferFrames);
        if (isDefault && !IsCableInput(picked.Name)) Err("warning: selected device is the system default render endpoint");

        var gate = new object();
        var chunks = new Queue<byte[]>();
        int queued = 0;
        bool eof = false;

        if (toneSec > 0)
        {
            int samples = (int)(48000 * toneSec);
            var pcm = new byte[samples * 2];
            for (int i = 0; i < samples; i++)
            {
                double s = Math.Sin(2 * Math.PI * 440.0 * i / 48000.0) * 0.35 * (volume / 100.0);
                short v = (short)Math.Max(-32768, Math.Min(32767, s * 32767.0));
                pcm[i * 2] = (byte)(v & 0xFF);
                pcm[i * 2 + 1] = (byte)((v >> 8) & 0xFF);
            }
            lock (gate) { chunks.Enqueue(pcm); queued += pcm.Length; eof = true; }
        }
        else
        {
            var t = new Thread((ThreadStart)delegate
            {
                var stdin = Console.OpenStandardInput();
                var buf = new byte[9600];
                try
                {
                    while (true)
                    {
                        int n = stdin.Read(buf, 0, buf.Length);
                        if (n <= 0) break;
                        var copy = new byte[n];
                        Buffer.BlockCopy(buf, 0, copy, 0, n);
                        if (volume != 100) ScaleVolume(copy, volume);
                        lock (gate) { chunks.Enqueue(copy); queued += n; }
                    }
                }
                catch { }
                lock (gate) eof = true;
            });
            t.IsBackground = true;
            t.Start();
        }

        var leftover = new MemoryStream();
        long written = 0;
        float peakTarget = 0, peakCableOut = 0, peakSpeaker = 0;
        // Wait for a short preroll so the first WASAPI buffer is not mostly silence
        // (Player writes ~20 ms chunks with a ~120 ms lead; the device buffer is ~150 ms).
        if (toneSec <= 0)
        {
            DateTime waitUntil = DateTime.UtcNow.AddMilliseconds(1000);
            while (DateTime.UtcNow < waitUntil)
            {
                int qwait; bool doneWait;
                lock (gate) { qwait = queued; doneWait = eof; }
                if (doneWait || qwait >= 48000 * 2 * 60 / 1000) break;
                Thread.Sleep(5);
            }
        }

        Fn<VoidDel>(client, 10)(client); // Start
        DateTime startAt = DateTime.UtcNow;
        DateTime lastMeter = DateTime.MinValue;
        DateTime lastData = DateTime.UtcNow;
        bool needPreroll = false;

        try
        {
            while (true)
            {
                bool done;
                int qn;
                lock (gate) { done = eof; qn = queued + (int)leftover.Length; }

                uint padding;
                Fn<GetPaddingDel>(client, 6)(client, out padding);
                int avail = (int)bufferFrames - (int)padding;

                if (done && qn <= 0)
                {
                    if (padding <= 48 || (DateTime.UtcNow - lastData).TotalMilliseconds > 300) break;
                    Thread.Sleep(5);
                    continue;
                }

                // Do not invent silence mid-stream. Old behaviour filled the whole free
                // device buffer with (partial audio + zero padding), which chopped speech
                // whenever stdin momentarily lagged behind the 150 ms buffer.
                if (!done && qn <= 0)
                {
                    needPreroll = true;
                    Thread.Sleep(5);
                    continue;
                }

                if (needPreroll && !done)
                {
                    int preroll = 48000 * 2 * 40 / 1000;
                    if (qn < preroll && avail > 240) { Thread.Sleep(5); continue; }
                    needPreroll = false;
                }

                if (avail < 240 && !(done && qn > 0 && avail > 0)) { Thread.Sleep(5); continue; }

                int srcNeed = avail * 2; // incoming 48k mono s16
                if (mix.rate != 0 && mix.rate != 48000) srcNeed = (int)((long)avail * 48000 / mix.rate) * 2;
                if (!done && qn < srcNeed)
                {
                    srcNeed = qn - (qn % 2);
                    if (srcNeed < 2) { Thread.Sleep(5); continue; }
                }
                if (srcNeed < 2) { Thread.Sleep(5); continue; }

                var src = new byte[srcNeed];
                int got = Pull(leftover, chunks, gate, ref queued, src);
                got -= (got % 2);
                if (got <= 0)
                {
                    if (done) continue;
                    Thread.Sleep(5);
                    continue;
                }
                lastData = DateTime.UtcNow;

                int srcFrames = got / 2;
                int dstFrames = srcFrames;
                if (mix.rate != 0 && mix.rate != 48000) dstFrames = (int)((long)srcFrames * mix.rate / 48000);
                if (dstFrames < 1) { Thread.Sleep(5); continue; }
                if (dstFrames > avail) dstFrames = avail;

                int wantBytes = dstFrames * (mix.frameBytes > 0 ? mix.frameBytes : 2);
                var piece = new byte[wantBytes];
                if (mix.frameBytes == 2 && mix.channels == 1 && mix.rate == 48000 && !mix.ieeeFloat)
                    Buffer.BlockCopy(src, 0, piece, 0, Math.Min(got, wantBytes));
                else FillFromS16Mono48(src, got, piece, wantBytes, mix);

                IntPtr pData;
                hr = Fn<GetBufDel>(render, 3)(render, (uint)dstFrames, out pData);
                if (hr != 0 || pData == IntPtr.Zero) { Thread.Sleep(5); continue; }
                Marshal.Copy(piece, 0, pData, wantBytes);
                Fn<RelBufDel>(render, 4)(render, (uint)dstFrames, 0u);
                written += got;

                if (meter && (DateTime.UtcNow - lastMeter).TotalMilliseconds >= 80)
                {
                    lastMeter = DateTime.UtcNow;
                    float tpk = ReadPeak(targetMeter);
                    float cok = ReadPeak(cableOutMeter);
                    float spk = ReadPeak(speakerMeter);
                    if (tpk > peakTarget) peakTarget = tpk;
                    if (cok > peakCableOut) peakCableOut = cok;
                    if (spk > peakSpeaker) peakSpeaker = spk;
                    Console.Error.WriteLine("METER {\"target\":" + F(tpk) + ",\"cableOut\":" + F(cok) + ",\"speakers\":" + F(spk) + ",\"targetName\":" + Quote(picked.Name) + ",\"speakerName\":" + Quote(speakerName) + ",\"cableOutName\":" + Quote(cableOutName) + "}");
                }

                if (toneSec > 0 && (DateTime.UtcNow - startAt).TotalSeconds > toneSec + 0.3 && done) break;
            }
        }
        finally
        {
            try { Fn<VoidDel>(client, 11)(client); } catch { } // Stop
        }

        Console.Error.WriteLine("DONE bytes=" + written + " peakTarget=" + F(peakTarget) + " peakCableOut=" + F(peakCableOut) + " peakSpeakers=" + F(peakSpeaker) + " device=" + Quote(picked.Name) + " speakerDevice=" + Quote(speakerName) + " isDefault=" + (isDefault ? "true" : "false"));
        return 0;
    }

    static string F(float v) { return v.ToString("0.0000", System.Globalization.CultureInfo.InvariantCulture); }

    static int Pull(MemoryStream leftover, Queue<byte[]> chunks, object gate, ref int queued, byte[] dest)
    {
        int need = dest.Length, off = 0;
        if (leftover.Length > leftover.Position)
        {
            int n = leftover.Read(dest, off, need);
            off += n; need -= n;
            if (leftover.Position >= leftover.Length) { leftover.SetLength(0); leftover.Position = 0; }
        }
        while (need > 0)
        {
            byte[] c;
            lock (gate)
            {
                if (chunks.Count == 0) break;
                c = chunks.Dequeue();
                queued -= c.Length;
            }
            if (c.Length <= need)
            {
                Buffer.BlockCopy(c, 0, dest, off, c.Length);
                off += c.Length; need -= c.Length;
            }
            else
            {
                Buffer.BlockCopy(c, 0, dest, off, need);
                leftover.SetLength(0); leftover.Position = 0;
                leftover.Write(c, need, c.Length - need);
                leftover.Position = 0;
                off += need; need = 0;
            }
        }
        return off;
    }

    static void ScaleVolume(byte[] pcm, int volume)
    {
        double g = volume / 100.0;
        for (int i = 0; i + 1 < pcm.Length; i += 2)
        {
            short v = (short)(pcm[i] | (pcm[i + 1] << 8));
            int s = (int)Math.Round(v * g);
            if (s > 32767) s = 32767;
            if (s < -32768) s = -32768;
            pcm[i] = (byte)(s & 0xFF);
            pcm[i + 1] = (byte)((s >> 8) & 0xFF);
        }
    }

    static IntPtr ActivateMeter(IntPtr dev)
    {
        if (dev == IntPtr.Zero) return IntPtr.Zero;
        try
        {
            IntPtr iid = GuidPtr(IID_IAudioMeterInformation);
            IntPtr p;
            int hr = Fn<ActivateDel>(dev, 3)(dev, iid, CLSCTX_ALL, IntPtr.Zero, out p);
            Marshal.FreeHGlobal(iid);
            return (hr == 0) ? p : IntPtr.Zero;
        }
        catch { return IntPtr.Zero; }
    }

    static float ReadPeak(IntPtr m)
    {
        if (m == IntPtr.Zero) return 0;
        try { float v; if (Fn<GetPeakDel>(m, 3)(m, out v) == 0) return v; } catch { }
        return 0;
    }

    struct Dev
    {
        public string Name;
        public string Id;
        public IntPtr Ptr;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROPERTYKEY { public Guid fmtid; public uint pid; }

    [StructLayout(LayoutKind.Explicit)]
    struct PROPVARIANT
    {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(8)] public IntPtr ptr;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    struct WAVEFORMATEX
    {
        public ushort wFormatTag, nChannels;
        public uint nSamplesPerSec, nAvgBytesPerSec;
        public ushort nBlockAlign, wBitsPerSample, cbSize;
    }
}
