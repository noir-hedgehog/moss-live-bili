using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// WASAPI shared-mode loopback capturer: records what a render device is playing,
// writes 16 kHz mono S16LE PCM to stdout. Never intended for CABLE Input/Output
// (that would feed MOSS downlink back into the uplink).
internal static class Program
{
    const int eRender = 0, eConsole = 0;
    const int DEVICE_STATE_ACTIVE = 0x1;
    const uint CLSCTX_ALL = 23;
    const uint STGM_READ = 0;
    const uint AUDCLNT_SHAREMODE_SHARED = 0;
    const uint FLAG_LOOPBACK = 0x00020000u;
    const uint FLAG_AUTOCONVERT = 0x80000000u;
    const uint FLAG_SRC_QUALITY = 0x08000000u;
    const ushort WAVE_FORMAT_PCM = 1;
    const int S_OK = 0;
    const int RATE = 16000;
    const int CH = 1;
    const int BITS = 16;

    static readonly Guid CLSID_MMDeviceEnumerator = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
    static readonly Guid IID_IMMDeviceEnumerator = new Guid("A95664D2-9614-4F35-A746-DE8DB63617E6");
    static readonly Guid IID_IMMDeviceCollection = new Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387FC4");
    static readonly Guid IID_IMMDevice = new Guid("D666063F-1587-4E43-81F1-B948E807363F");
    static readonly Guid IID_IPropertyStore = new Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99");
    static readonly Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    static readonly Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
    static readonly Guid PKEY_Device_FriendlyName_Fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0");
    const uint PKEY_Device_FriendlyName_Pid = 14;

    [DllImport("ole32.dll")] static extern int CoInitializeEx(IntPtr pv, int coInit);
    [DllImport("ole32.dll")] static extern int CoCreateInstance(ref Guid clsid, IntPtr unk, uint ctx, ref Guid iid, out IntPtr ppv);
    [DllImport("ole32.dll")] static extern void CoTaskMemFree(IntPtr p);
    [DllImport("ole32.dll")] static extern int PropVariantClear(ref PROPVARIANT pvar);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int QIDel(IntPtr self, ref Guid iid, out IntPtr ppv);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate uint AddRefDel(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int EnumEndpointsDel(IntPtr self, int dataFlow, int stateMask, out IntPtr col);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetDefaultDel(IntPtr self, int dataFlow, int role, out IntPtr dev);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetCountDel(IntPtr self, out uint count);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ItemDel(IntPtr self, uint index, out IntPtr dev);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ActivateDel(IntPtr self, IntPtr iid, uint clsctx, IntPtr act, out IntPtr iface);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int OpenStoreDel(IntPtr self, uint access, out IntPtr store);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetIdDel(IntPtr self, out IntPtr id);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetValueDel(IntPtr self, ref PROPERTYKEY key, out PROPVARIANT pv);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int InitDel(IntPtr self, uint share, uint flags, long buf, long period, IntPtr format, IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetMixFormatDel(IntPtr self, out IntPtr fmt);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int VoidDel(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetServiceDel(IntPtr self, IntPtr iid, out IntPtr iface);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetBufferDel(IntPtr self, out IntPtr data, out uint frames, out uint flags, out ulong pos, out ulong qpc);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ReleaseBufferDel(IntPtr self, uint frames);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetNextDel(IntPtr self, out uint frames);

    [StructLayout(LayoutKind.Sequential)] struct PROPERTYKEY { public Guid fmtid; public uint pid; }
    [StructLayout(LayoutKind.Sequential)] struct PROPVARIANT
    {
        public ushort vt, wReserved1, wReserved2, wReserved3;
        public IntPtr p1, p2;
    }
    [StructLayout(LayoutKind.Sequential)] struct WAVEFORMATEX
    {
        public ushort wFormatTag, nChannels;
        public uint nSamplesPerSec, nAvgBytesPerSec;
        public ushort nBlockAlign, wBitsPerSample, cbSize;
    }

    static IntPtr Vtbl(IntPtr obj, int index) { return Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj), index * IntPtr.Size); }
    static T Del<T>(IntPtr obj, int index) where T : class { return (T)(object)Marshal.GetDelegateForFunctionPointer(Vtbl(obj, index), typeof(T)); }

    static string DeviceName(IntPtr dev)
    {
        IntPtr store;
        if (Del<OpenStoreDel>(dev, 4)(dev, STGM_READ, out store) != S_OK || store == IntPtr.Zero) return "";
        try
        {
            PROPERTYKEY key = new PROPERTYKEY { fmtid = PKEY_Device_FriendlyName_Fmtid, pid = PKEY_Device_FriendlyName_Pid };
            PROPVARIANT pv;
            if (Del<GetValueDel>(store, 5)(store, ref key, out pv) != S_OK) return "";
            try
            {
                if (pv.vt == 31 && pv.p1 != IntPtr.Zero) return Marshal.PtrToStringUni(pv.p1) ?? "";
                return "";
            }
            finally { PropVariantClear(ref pv); }
        }
        finally { Del<AddRefDel>(store, 2)(store); }
    }

    static string DeviceId(IntPtr dev)
    {
        IntPtr p;
        if (Del<GetIdDel>(dev, 5)(dev, out p) != S_OK || p == IntPtr.Zero) return "";
        try { return Marshal.PtrToStringUni(p) ?? ""; }
        finally { CoTaskMemFree(p); }
    }

    static bool IsCableFamily(string name)
    {
        string n = (name ?? "").ToLowerInvariant();
        if (!n.Contains("cable")) return false;
        if (n.Contains("input") || n.Contains("output") || n.Contains("16ch") || n.Contains("16 ch")) return true;
        return n.Contains("vb-audio") || n.Contains("vb audio");
    }

    static int Main(string[] args)
    {
        try
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            CoInitializeEx(IntPtr.Zero, 0);
            string want = "";
            bool listOnly = false;
            double seconds = 0;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--list") listOnly = true;
                else if (args[i] == "--device" && i + 1 < args.Length) want = args[++i];
                else if (args[i] == "--seconds" && i + 1 < args.Length) double.TryParse(args[++i], out seconds);
            }

            Guid clsid = CLSID_MMDeviceEnumerator, iidEnum = IID_IMMDeviceEnumerator;
            IntPtr enumer;
            if (CoCreateInstance(ref clsid, IntPtr.Zero, CLSCTX_ALL, ref iidEnum, out enumer) != S_OK)
                return Die("CoCreateInstance IMMDeviceEnumerator failed");

            IntPtr defDev;
            Del<GetDefaultDel>(enumer, 4)(enumer, eRender, eConsole, out defDev);
            string defName = defDev != IntPtr.Zero ? DeviceName(defDev) : "";
            string defId = defDev != IntPtr.Zero ? DeviceId(defDev) : "";

            if (listOnly)
            {
                IntPtr col;
                if (Del<EnumEndpointsDel>(enumer, 3)(enumer, eRender, DEVICE_STATE_ACTIVE, out col) != S_OK)
                    return Die("EnumEndpoints failed");
                uint n;
                Del<GetCountDel>(col, 3)(col, out n);
                Console.Write("{\"defaultName\":" + Json(defName) + ",\"devices\":[");
                bool first = true;
                for (uint i = 0; i < n; i++)
                {
                    IntPtr dev;
                    if (Del<ItemDel>(col, 4)(col, i, out dev) != S_OK) continue;
                    string name = DeviceName(dev);
                    string id = DeviceId(dev);
                    if (!first) Console.Write(",");
                    first = false;
                    bool isDef = !string.IsNullOrEmpty(defId) && id == defId;
                    Console.Write("{\"name\":" + Json(name) + ",\"id\":" + Json(id) + ",\"isDefault\":" + (isDef ? "true" : "false") + ",\"cable\":" + (IsCableFamily(name) ? "true" : "false") + "}");
                    Del<AddRefDel>(dev, 2)(dev);
                }
                Console.Write("]}");
                return 0;
            }

            IntPtr chosen = IntPtr.Zero;
            string chosenName = "";
            if (!string.IsNullOrEmpty(want))
            {
                IntPtr col;
                Del<EnumEndpointsDel>(enumer, 3)(enumer, eRender, DEVICE_STATE_ACTIVE, out col);
                uint n;
                Del<GetCountDel>(col, 3)(col, out n);
                string q = want.ToLowerInvariant();
                for (uint i = 0; i < n; i++)
                {
                    IntPtr dev;
                    if (Del<ItemDel>(col, 4)(col, i, out dev) != S_OK) continue;
                    string name = DeviceName(dev);
                    if (name.ToLowerInvariant().Contains(q)) { chosen = dev; chosenName = name; break; }
                    Del<AddRefDel>(dev, 2)(dev);
                }
                if (chosen == IntPtr.Zero) return Die("device not found: " + want);
            }
            else
            {
                chosen = defDev;
                chosenName = defName;
            }

            if (chosen == IntPtr.Zero) return Die("no render device");
            if (IsCableFamily(chosenName))
                return Die("refusing to loop back \"" + chosenName + "\" (CABLE would feed MOSS downlink into the uplink)");

            IntPtr iidClient = Marshal.AllocHGlobal(16);
            Marshal.StructureToPtr(IID_IAudioClient, iidClient, false);
            IntPtr client;
            int ar = Del<ActivateDel>(chosen, 3)(chosen, iidClient, CLSCTX_ALL, IntPtr.Zero, out client);
            Marshal.FreeHGlobal(iidClient);
            if (ar != S_OK || client == IntPtr.Zero) return Die("Activate IAudioClient failed hr=" + ar);

            WAVEFORMATEX fmt = new WAVEFORMATEX
            {
                wFormatTag = WAVE_FORMAT_PCM,
                nChannels = CH,
                nSamplesPerSec = RATE,
                wBitsPerSample = BITS,
                nBlockAlign = (ushort)(CH * BITS / 8),
                nAvgBytesPerSec = (uint)(RATE * CH * BITS / 8),
                cbSize = 0
            };
            IntPtr pFmt = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WAVEFORMATEX)));
            Marshal.StructureToPtr(fmt, pFmt, false);
            uint flags = FLAG_LOOPBACK | FLAG_AUTOCONVERT | FLAG_SRC_QUALITY;
            long bufNs = 30 * 10000; // 30 ms
            int ir = Del<InitDel>(client, 3)(client, AUDCLNT_SHAREMODE_SHARED, flags, bufNs, 0, pFmt, IntPtr.Zero);
            Marshal.FreeHGlobal(pFmt);
            if (ir != S_OK) return Die("IAudioClient.Initialize loopback failed hr=0x" + ir.ToString("X8") + " device=" + chosenName);

            IntPtr iidCap = Marshal.AllocHGlobal(16);
            Marshal.StructureToPtr(IID_IAudioCaptureClient, iidCap, false);
            IntPtr cap;
            int gs = Del<GetServiceDel>(client, 14)(client, iidCap, out cap);
            Marshal.FreeHGlobal(iidCap);
            if (gs != S_OK || cap == IntPtr.Zero) return Die("GetService IAudioCaptureClient failed hr=" + gs);

            if (Del<VoidDel>(client, 10)(client) != S_OK) return Die("IAudioClient.Start failed");
            Console.Error.WriteLine("LOOPBACK_OK device=\"" + chosenName + "\" rate=" + RATE + " ch=" + CH);
            var stdout = Console.OpenStandardOutput();
            var t0 = DateTime.UtcNow;
            long bytes = 0;
            int peak = 0;
            var tmp = new byte[RATE * 2]; // 1s
            while (!Console.IsInputRedirected ? true : true)
            {
                if (seconds > 0 && (DateTime.UtcNow - t0).TotalSeconds >= seconds) break;
                uint avail;
                Del<GetNextDel>(cap, 5)(cap, out avail);
                if (avail == 0) { Thread.Sleep(5); continue; }
                IntPtr data;
                uint frames, cflags;
                ulong pos, qpc;
                if (Del<GetBufferDel>(cap, 3)(cap, out data, out frames, out cflags, out pos, out qpc) != S_OK)
                {
                    Thread.Sleep(5);
                    continue;
                }
                int nbytes = (int)frames * 2;
                if (nbytes > 0 && data != IntPtr.Zero)
                {
                    if (nbytes > tmp.Length) tmp = new byte[nbytes];
                    Marshal.Copy(data, tmp, 0, nbytes);
                    if ((cflags & 0x2) != 0) Array.Clear(tmp, 0, nbytes); // silent flag
                    for (int i = 0; i < nbytes; i += 2)
                    {
                        int s = tmp[i] | (tmp[i + 1] << 8);
                        if (s >= 32768) s -= 65536;
                        int a = s < 0 ? -s : s;
                        if (a > peak) peak = a;
                    }
                    stdout.Write(tmp, 0, nbytes);
                    bytes += nbytes;
                }
                Del<ReleaseBufferDel>(cap, 4)(cap, frames);
            }
            Del<VoidDel>(client, 11)(client); // Stop
            Console.Error.WriteLine("LOOPBACK_DONE bytes=" + bytes + " peak=" + peak);
            return 0;
        }
        catch (Exception ex)
        {
            return Die(ex.Message);
        }
    }

    static int Die(string msg)
    {
        Console.Error.WriteLine("LOOPBACK_ERR " + msg);
        return 1;
    }

    static string Json(string s)
    {
        if (s == null) s = "";
        var sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }
}
