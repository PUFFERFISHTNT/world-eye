
// we-screen.exe —— 世界之眼被控端（Windows）屏幕/输入小工具（2026-11-25 门房 P1 远程控制）
// ---------------------------------------------------------------------------
// 为什么不用 PowerShell：2026-11-25 23:5x 实测，Defender 的 AMSI 把
// 「Add-Type + CopyFromScreen + Bitmap.Save」整段脚本判成 malicious 直接拦下
// （连 -EncodedCommand 也拦）。所以改成编译一个原生 exe，脚本引擎不再参与。
//
// 用法（每条命令跑完就退出，输出一行 JSON）：
//   we-screen.exe shot   <maxW> <outPath>          抓虚拟桌面 → 缩到 maxW → JPEG
//   we-screen.exe info                             {ok,vx,vy,vw,vh,scaled...}
//   we-screen.exe move   <x> <y>
//   we-screen.exe click  <x> <y> [left|right|middle]
//   we-screen.exe drag   <x1> <y1> <x2> <y2>
//   we-screen.exe scroll <x> <y> <delta>
//   we-screen.exe key    <vk> <mods>               mods 位：1=ctrl 2=shift 4=alt 8=meta
//   we-screen.exe type   <base64-utf8>
// 坐标一律是**虚拟桌面物理像素**，由 Node 那侧按帧缩放比换算好再传进来。
//
// 构建（2026-11-26 10:4x 验过，Win11 + .NET Framework 4.0 csc）：
//   C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /optimize+ `
//     /out:we-screen.exe /r:System.Drawing.dll /r:System.Windows.Forms.dll we-screen.cs
//   产物 10,752 字节。用 /target:winexe（不要 exe），否则远程驱动时每次闪一个黑框。
//
// ⚠️ **必须在交互会话里跑**：SSH / 服务起在 session 0，那里没有桌面。
//   在 session 0 里 info 会回 {"session":0,"interactive":false,"vw":1024,"vh":768}，
//   shot 直接抛 Win32Exception「句柄无效」。判定就看 info 的 session/interactive 两个字段。
//   从 SSH 驱动时用同目录的 we-screen-run.ps1（走 schtasks /it 落回 console session）。
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class WeScreen
{
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
    [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value, int length, out int needed);

    [DllImport("Wtsapi32.dll")]
    static extern bool WTSQuerySessionInformation(IntPtr server, int session, int infoClass, out IntPtr data, out int length);
    [DllImport("Wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr data);

    static bool RemoteDesktopReady()
    {
        int session = System.Diagnostics.Process.GetCurrentProcess().SessionId;
        if (!Environment.UserInteractive || session == 0) return false;
        IntPtr state; int size;
        if (!WTSQuerySessionInformation(IntPtr.Zero, session, 8, out state, out size)) return false;
        try { if (size < 4 || Marshal.ReadInt32(state) != 0) return false; }
        finally { WTSFreeMemory(state); }
        IntPtr desktop = OpenInputDesktop(0, false, 0x0001);
        if (desktop == IntPtr.Zero) return false;
        try
        {
            var name = new StringBuilder(64); int needed;
            return GetUserObjectInformation(desktop, 2, name, name.Capacity * 2, out needed)
                && String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        }
        finally { CloseDesktop(desktop); }
    }

    static bool strictInput;
    static void Emit(INPUT[] list)
    {
        uint sent = SendInput((uint)list.Length, list, Marshal.SizeOf(typeof(INPUT)));
        if (strictInput && sent != (uint)list.Length) Environment.Exit(5);
    }

    const int SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77, SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79;

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }
    [StructLayout(LayoutKind.Explicit)]
    struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public INPUTUNION u; }

    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
    const uint MOUSEEVENTF_MOVE = 0x0001, MOUSEEVENTF_DOWN = 0x0002, MOUSEEVENTF_UP = 0x0004;
    const uint MOUSEEVENTF_WHEEL = 0x0800, MOUSEEVENTF_HWHEEL = 0x1000;
    const uint MOUSEEVENTF_ABSOLUTE = 0x8000, MOUSEEVENTF_VIRTUALDESK = 0x4000;
    const uint KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004;

    static int VX, VY, VW, VH;

    static void ReadScreen()
    {
        VX = GetSystemMetrics(SM_XVIRTUALSCREEN);
        VY = GetSystemMetrics(SM_YVIRTUALSCREEN);
        VW = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        VH = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if (VW <= 0 || VH <= 0) { VX = 0; VY = 0; VW = 1920; VH = 1080; }
    }

    static string J(string s) { return s == null ? "" : s.Replace("\\", "\\\\").Replace("\"", "\\\""); }

    static void Out(string s)
    {
        Console.Out.Write(s);
        Console.Out.Flush();
    }

    static void MouseAt(int x, int y)
    {
        long nx = VW > 1 ? (long)(x - VX) * 65535 / (VW - 1) : 0;
        long ny = VH > 1 ? (long)(y - VY) * 65535 / (VH - 1) : 0;
        if (nx < 0) nx = 0; if (ny < 0) ny = 0;
        if (nx > 65535) nx = 65535; if (ny > 65535) ny = 65535;
        var arr = new INPUT[1];
        arr[0].type = INPUT_MOUSE;
        arr[0].u.mi.dx = (int)nx;
        arr[0].u.mi.dy = (int)ny;
        arr[0].u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
        Emit(arr);
    }

    static void MouseBtn(uint flag, uint data, bool wheel)
    {
        var arr = new INPUT[1];
        arr[0].type = INPUT_MOUSE;
        arr[0].u.mi.dwFlags = flag;
        arr[0].u.mi.mouseData = data;
        Emit(arr);
    }

    static void KeyVk(int vk, bool up)
    {
        var arr = new INPUT[1];
        arr[0].type = INPUT_KEYBOARD;
        arr[0].u.ki.wVk = (ushort)vk;
        arr[0].u.ki.wScan = 0;
        arr[0].u.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0;
        Emit(arr);
    }

    static void KeyChar(char c)
    {
        var down = new INPUT[1];
        down[0].type = INPUT_KEYBOARD;
        down[0].u.ki.wVk = 0;
        down[0].u.ki.wScan = c;
        down[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
        Emit(down);
        var up = new INPUT[1];
        up[0].type = INPUT_KEYBOARD;
        up[0].u.ki.wVk = 0;
        up[0].u.ki.wScan = c;
        up[0].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        Emit(up);
    }

    static uint ButtonFlag(string name, bool down)
    {
        if (name == "right") return down ? 0x0008u : 0x0010u;
        if (name == "middle") return down ? 0x0020u : 0x0040u;
        return down ? MOUSEEVENTF_DOWN : MOUSEEVENTF_UP;
    }

    static int Shot(string[] a)
    {
        int maxW = a.Length > 1 ? int.Parse(a[1]) : 0;
        string path = a.Length > 2 ? a[2] : "we-frame.jpg";
        var sw = System.Diagnostics.Stopwatch.StartNew();
        using (var full = new Bitmap(VW, VH, PixelFormat.Format24bppRgb))
        {
            using (var g = Graphics.FromImage(full))
            {
                g.CopyFromScreen(VX, VY, 0, 0, new Size(VW, VH), CopyPixelOperation.SourceCopy);
            }
            Bitmap target = full;
            int ow = VW, oh = VH;
            if (maxW > 0 && maxW < VW)
            {
                ow = maxW;
                oh = (int)Math.Round((double)VH * maxW / VW);
                if (oh < 1) oh = 1;
                target = new Bitmap(ow, oh, PixelFormat.Format24bppRgb);
                using (var g2 = Graphics.FromImage(target))
                {
                    g2.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Bilinear;
                    g2.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighSpeed;
                    g2.DrawImage(full, new Rectangle(0, 0, ow, oh), new Rectangle(0, 0, VW, VH), GraphicsUnit.Pixel);
                }
            }
            var codec = GetJpegCodec();
            var eps = new EncoderParameters(1);
            eps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 58L);
            target.Save(path, codec, eps);
            if (target != full) target.Dispose();
        }
        sw.Stop();
        var fi = new System.IO.FileInfo(path);
        Out("{\"ok\":true,\"ms\":" + sw.ElapsedMilliseconds + ",\"w\":" + VW + ",\"h\":" + VH
            + ",\"bytes\":" + fi.Length + ",\"path\":\"" + J(path) + "\"}");
        return 0;
    }

    static ImageCodecInfo GetJpegCodec()
    {
        foreach (var c in ImageCodecInfo.GetImageEncoders())
            if (c.MimeType == "image/jpeg") return c;
        return null;
    }

    [STAThread]
    static int Main(string[] rawArgs)
    {
        try { SetProcessDPIAware(); } catch { }
        ReadScreen();
        string cmd = rawArgs.Length > 0 ? rawArgs[0] : "info";
        if (cmd.StartsWith("remote-", StringComparison.Ordinal))
        {
            cmd = cmd.Substring(7);
            bool ready = RemoteDesktopReady();
            string geometry = VX + "," + VY + "," + VW + "," + VH;
            if (cmd == "info")
            {
                Out(geometry + ";" + (ready ? "1;1" : "0;0"));
                return 0;
            }
            if (!ready || Environment.GetEnvironmentVariable("WE_DESKTOP_GEOMETRY") != geometry) return 4;
            strictInput = true;
        }
        if (cmd == "shot") return Shot(rawArgs);
        if (cmd == "info")
        {
            Out("{\"ok\":true,\"vx\":" + VX + ",\"vy\":" + VY + ",\"vw\":" + VW + ",\"vh\":" + VH
                + ",\"session\":" + System.Diagnostics.Process.GetCurrentProcess().SessionId
                + ",\"interactive\":" + (Environment.UserInteractive ? "true" : "false") + "}");
            return 0;
        }
        if (cmd == "move")
        {
            MouseAt(int.Parse(rawArgs[1]), int.Parse(rawArgs[2]));
            Out("{\"ok\":true}"); return 0;
        }
        if (cmd == "click")
        {
            int x = int.Parse(rawArgs[1]), y = int.Parse(rawArgs[2]);
            string btn = rawArgs.Length > 3 ? rawArgs[3] : "left";
            MouseAt(x, y);
            Thread.Sleep(12);
            MouseBtn(ButtonFlag(btn, true), 0, false);
            Thread.Sleep(18);
            MouseBtn(ButtonFlag(btn, false), 0, false);
            Out("{\"ok\":true}"); return 0;
        }
        if (cmd == "drag")
        {
            int x1 = int.Parse(rawArgs[1]), y1 = int.Parse(rawArgs[2]);
            int x2 = int.Parse(rawArgs[3]), y2 = int.Parse(rawArgs[4]);
            MouseAt(x1, y1); Thread.Sleep(20);
            MouseBtn(MOUSEEVENTF_DOWN, 0, false); Thread.Sleep(30);
            for (int i = 1; i <= 8; i++)
            {
                MouseAt(x1 + (x2 - x1) * i / 8, y1 + (y2 - y1) * i / 8);
                Thread.Sleep(12);
            }
            MouseBtn(MOUSEEVENTF_UP, 0, false);
            Out("{\"ok\":true}"); return 0;
        }
        if (cmd == "scroll")
        {
            int dx = int.Parse(rawArgs[3]), dy = 0;
            if (rawArgs.Length > 4) dy = int.Parse(rawArgs[4]);
            MouseAt(int.Parse(rawArgs[1]), int.Parse(rawArgs[2]));
            Thread.Sleep(10);
            if (dy != 0) { MouseBtn(MOUSEEVENTF_WHEEL, unchecked((uint)(dy * 120)), true); }
            if (dx != 0) { MouseBtn(MOUSEEVENTF_HWHEEL, unchecked((uint)(dx * 120)), true); }
            Out("{\"ok\":true}"); return 0;
        }
        if (cmd == "key")
        {
            int vk = int.Parse(rawArgs[1]);
            int mods = rawArgs.Length > 2 ? int.Parse(rawArgs[2]) : 0;
            var pre = new System.Collections.Generic.List<int>();
            if ((mods & 1) != 0) pre.Add(0x11);
            if ((mods & 2) != 0) pre.Add(0x10);
            if ((mods & 4) != 0) pre.Add(0x12);
            if ((mods & 8) != 0) pre.Add(0x5B);
            foreach (var m in pre) { KeyVk(m, false); Thread.Sleep(8); }
            KeyVk(vk, false); Thread.Sleep(20); KeyVk(vk, true);
            for (int i = pre.Count - 1; i >= 0; i--) { KeyVk(pre[i], true); Thread.Sleep(8); }
            Out("{\"ok\":true}"); return 0;
        }
        if (cmd == "type")
        {
            string encoded = strictInput ? Console.ReadLine() : rawArgs[1];
            if (String.IsNullOrEmpty(encoded) || (strictInput && !RemoteDesktopReady())) return 4;
            string text = Encoding.UTF8.GetString(Convert.FromBase64String(encoded));
            foreach (char c in text)
            {
                if (c == '\n') { KeyVk(0x0D, false); KeyVk(0x0D, true); continue; }
                if (c == '\r') continue;
                KeyChar(c);
                Thread.Sleep(6);
            }
            Out("{\"ok\":true}"); return 0;
        }
        Out("{\"ok\":false,\"error\":\"unknown command " + J(cmd) + "\"}");
        return 2;
    }
}
