param(
  [Parameter(Mandatory = $true)][string]$Url,
  [int]$Width = 460,
  [int]$Height = 720,
  [int]$PosX = -99999,
  [int]$PosY = -99999,
  [int]$TopMost = 1,
  [string]$Theme = 'light',
  [string]$UserDataDir = '',
  [string]$Mode = 'console',
  [int]$OrbX = -99999,
  [int]$OrbY = -99999,
  [int]$MiniBarX = -99999,
  [int]$MiniBarY = -99999,
  [int]$Maximized = 0,
  [string]$FocusEventPrefix = 'Local\ContextCacheFocus_'
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$csharp = @"
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Windows.Forms;

namespace ContextCacheHost {
    public enum WindowMode {
        Console = 0,
        MiniBar = 1,
        Orb = 2
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT_WIN32 {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct SIZE_WIN32 {
        public int cx;
        public int cy;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    public struct BLENDFUNCTION {
        public byte BlendOp;
        public byte BlendFlags;
        public byte SourceConstantAlpha;
        public byte AlphaFormat;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MINMAXINFO {
        public POINT_WIN32 ptReserved;
        public POINT_WIN32 ptMaxSize;
        public POINT_WIN32 ptMaxPosition;
        public POINT_WIN32 ptMinTrackSize;
        public POINT_WIN32 ptMaxTrackSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MARGINS {
        public int cxLeftWidth;
        public int cxRightWidth;
        public int cyTopHeight;
        public int cyBottomHeight;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct COREWEBVIEW2_COLOR {
        public byte A;
        public byte R;
        public byte G;
        public byte B;
    }

    [ComImport, Guid("4e8a3389-c9d8-4bd2-b6b5-124fee6cc14d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler {
        [PreserveSig] int Invoke(int errorCode, [MarshalAs(UnmanagedType.Interface)] ICoreWebView2Environment createdEnvironment);
    }

    [ComImport, Guid("6c4819f3-c9b7-4260-8127-c9f5bde7f68c"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2CreateCoreWebView2ControllerCompletedHandler {
        [PreserveSig] int Invoke(int errorCode, [MarshalAs(UnmanagedType.Interface)] ICoreWebView2Controller createdController);
    }

    [ComImport, Guid("57213f19-00e6-49fa-8e07-898ea01ecbd2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2WebMessageReceivedEventHandler {
        [PreserveSig] int Invoke([MarshalAs(UnmanagedType.Interface)] ICoreWebView2 sender, [MarshalAs(UnmanagedType.Interface)] ICoreWebView2WebMessageReceivedEventArgs args);
    }

    [ComImport, Guid("0f99a40c-e962-4207-9e92-e3d542eff849"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2WebMessageReceivedEventArgs {
        [PreserveSig] int get_Source([MarshalAs(UnmanagedType.LPWStr)] out string source);
        [PreserveSig] int get_WebMessageAsJson([MarshalAs(UnmanagedType.LPWStr)] out string webMessageAsJson);
        [PreserveSig] int TryGetWebMessageAsString([MarshalAs(UnmanagedType.LPWStr)] out string resultAsString);
    }

    [ComImport, Guid("d33a35bf-1c49-4f98-93ab-006e0533fe1c"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2NavigationCompletedEventHandler {
        [PreserveSig] int Invoke([MarshalAs(UnmanagedType.Interface)] ICoreWebView2 sender, [MarshalAs(UnmanagedType.Interface)] ICoreWebView2NavigationCompletedEventArgs args);
    }

    [ComImport, Guid("30d68b7d-20d9-4752-a9ca-ec8448fbb5c1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2NavigationCompletedEventArgs {
        [PreserveSig] int get_IsSuccess(out int isSuccess);
        [PreserveSig] int get_WebErrorStatus(out int webErrorStatus);
        [PreserveSig] int get_NavigationId(out ulong navigationId);
    }

    [ComImport, Guid("b96d755e-0319-4e92-a296-23436f46a1fc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2Environment {
        [PreserveSig] int CreateCoreWebView2Controller(IntPtr parentWindow, [MarshalAs(UnmanagedType.Interface)] ICoreWebView2CreateCoreWebView2ControllerCompletedHandler handler);
    }

    [ComImport, Guid("4d00c0d1-9434-4eb6-8078-8697a560334f"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2Controller {
        [PreserveSig] int get_IsVisible(out int isVisible);
        [PreserveSig] int put_IsVisible(int isVisible);
        [PreserveSig] int get_Bounds(out RECT bounds);
        [PreserveSig] int put_Bounds(RECT bounds);
        [PreserveSig] int get_ZoomFactor(out double zoomFactor);
        [PreserveSig] int put_ZoomFactor(double zoomFactor);
        [PreserveSig] int add_ZoomFactorChanged(IntPtr handler, out long token);
        [PreserveSig] int remove_ZoomFactorChanged(long token);
        [PreserveSig] int SetBoundsAndZoomFactor(RECT bounds, double zoomFactor);
        [PreserveSig] int MoveFocus(int reason);
        [PreserveSig] int add_MoveFocusRequested(IntPtr handler, out long token);
        [PreserveSig] int remove_MoveFocusRequested(long token);
        [PreserveSig] int add_GotFocus(IntPtr handler, out long token);
        [PreserveSig] int remove_GotFocus(long token);
        [PreserveSig] int add_LostFocus(IntPtr handler, out long token);
        [PreserveSig] int remove_LostFocus(long token);
        [PreserveSig] int add_AcceleratorKeyPressed(IntPtr handler, out long token);
        [PreserveSig] int remove_AcceleratorKeyPressed(long token);
        [PreserveSig] int get_ParentWindow(out IntPtr parentWindow);
        [PreserveSig] int put_ParentWindow(IntPtr parentWindow);
        [PreserveSig] int NotifyParentWindowPositionChanged();
        [PreserveSig] int Close();
        [PreserveSig] int get_CoreWebView2([MarshalAs(UnmanagedType.Interface)] out ICoreWebView2 coreWebView2);
    }

    [ComImport, Guid("c979903e-d4ca-4228-92eb-47ee3fa96eab"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2Controller2 {
        [PreserveSig] int get_IsVisible(out int isVisible);
        [PreserveSig] int put_IsVisible(int isVisible);
        [PreserveSig] int get_Bounds(out RECT bounds);
        [PreserveSig] int put_Bounds(RECT bounds);
        [PreserveSig] int get_ZoomFactor(out double zoomFactor);
        [PreserveSig] int put_ZoomFactor(double zoomFactor);
        [PreserveSig] int add_ZoomFactorChanged(IntPtr handler, out long token);
        [PreserveSig] int remove_ZoomFactorChanged(long token);
        [PreserveSig] int SetBoundsAndZoomFactor(RECT bounds, double zoomFactor);
        [PreserveSig] int MoveFocus(int reason);
        [PreserveSig] int add_MoveFocusRequested(IntPtr handler, out long token);
        [PreserveSig] int remove_MoveFocusRequested(long token);
        [PreserveSig] int add_GotFocus(IntPtr handler, out long token);
        [PreserveSig] int remove_GotFocus(long token);
        [PreserveSig] int add_LostFocus(IntPtr handler, out long token);
        [PreserveSig] int remove_LostFocus(long token);
        [PreserveSig] int add_AcceleratorKeyPressed(IntPtr handler, out long token);
        [PreserveSig] int remove_AcceleratorKeyPressed(long token);
        [PreserveSig] int get_ParentWindow(out IntPtr parentWindow);
        [PreserveSig] int put_ParentWindow(IntPtr parentWindow);
        [PreserveSig] int NotifyParentWindowPositionChanged();
        [PreserveSig] int Close();
        [PreserveSig] int get_CoreWebView2([MarshalAs(UnmanagedType.Interface)] out ICoreWebView2 coreWebView2);
        [PreserveSig] int get_DefaultBackgroundColor(out COREWEBVIEW2_COLOR backgroundColor);
        [PreserveSig] int put_DefaultBackgroundColor(COREWEBVIEW2_COLOR backgroundColor);
    }

    [ComImport, Guid("76eceacb-0462-4d94-ac83-423a6793775e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2 {
        [PreserveSig] int get_Settings(out IntPtr settings);
        [PreserveSig] int get_Source([MarshalAs(UnmanagedType.LPWStr)] out string uri);
        [PreserveSig] int Navigate([MarshalAs(UnmanagedType.LPWStr)] string uri);
        [PreserveSig] int NavigateToString([MarshalAs(UnmanagedType.LPWStr)] string htmlContent);
        [PreserveSig] int add_NavigationStarting(IntPtr h, out long t);
        [PreserveSig] int remove_NavigationStarting(long t);
        [PreserveSig] int add_ContentLoading(IntPtr h, out long t);
        [PreserveSig] int remove_ContentLoading(long t);
        [PreserveSig] int add_SourceChanged(IntPtr h, out long t);
        [PreserveSig] int remove_SourceChanged(long t);
        [PreserveSig] int add_HistoryChanged(IntPtr h, out long t);
        [PreserveSig] int remove_HistoryChanged(long t);
        [PreserveSig] int add_NavigationCompleted([MarshalAs(UnmanagedType.Interface)] ICoreWebView2NavigationCompletedEventHandler handler, out long token);
        [PreserveSig] int remove_NavigationCompleted(long t);
        [PreserveSig] int add_FrameNavigationStarting(IntPtr h, out long t);
        [PreserveSig] int remove_FrameNavigationStarting(long t);
        [PreserveSig] int add_FrameNavigationCompleted(IntPtr h, out long t);
        [PreserveSig] int remove_FrameNavigationCompleted(long t);
        [PreserveSig] int add_ScriptDialogOpening(IntPtr h, out long t);
        [PreserveSig] int remove_ScriptDialogOpening(long t);
        [PreserveSig] int add_PermissionRequested(IntPtr h, out long t);
        [PreserveSig] int remove_PermissionRequested(long t);
        [PreserveSig] int add_ProcessFailed(IntPtr h, out long t);
        [PreserveSig] int remove_ProcessFailed(long t);
        [PreserveSig] int AddScriptToExecuteOnDocumentCreated([MarshalAs(UnmanagedType.LPWStr)] string js, IntPtr handler);
        [PreserveSig] int RemoveScriptToExecuteOnDocumentCreated([MarshalAs(UnmanagedType.LPWStr)] string id);
        [PreserveSig] int ExecuteScript([MarshalAs(UnmanagedType.LPWStr)] string js, IntPtr handler);
        [PreserveSig] int CapturePreview(int fmt, IntPtr stream, IntPtr handler);
        [PreserveSig] int Reload();
        [PreserveSig] int PostWebMessageAsJson([MarshalAs(UnmanagedType.LPWStr)] string json);
        [PreserveSig] int PostWebMessageAsString([MarshalAs(UnmanagedType.LPWStr)] string msg);
        [PreserveSig] int add_WebMessageReceived([MarshalAs(UnmanagedType.Interface)] ICoreWebView2WebMessageReceivedEventHandler handler, out long token);
    }

    internal sealed class OrbMenuColorTable : ProfessionalColorTable {
        private readonly bool _dark;
        public OrbMenuColorTable(bool dark) { _dark = dark; }
        public override Color ToolStripDropDownBackground { get { return _dark ? Color.FromArgb(24, 25, 27) : Color.FromArgb(252, 252, 253); } }
        public override Color MenuBorder { get { return _dark ? Color.FromArgb(54, 58, 63) : Color.FromArgb(217, 217, 224); } }
        public override Color MenuItemBorder { get { return _dark ? Color.FromArgb(54, 58, 63) : Color.FromArgb(217, 217, 224); } }
        public override Color MenuItemSelected { get { return _dark ? Color.FromArgb(39, 42, 45) : Color.FromArgb(240, 240, 243); } }
        public override Color MenuItemSelectedGradientBegin { get { return MenuItemSelected; } }
        public override Color MenuItemSelectedGradientEnd { get { return MenuItemSelected; } }
        public override Color ImageMarginGradientBegin { get { return ToolStripDropDownBackground; } }
        public override Color ImageMarginGradientMiddle { get { return ToolStripDropDownBackground; } }
        public override Color ImageMarginGradientEnd { get { return ToolStripDropDownBackground; } }
        public override Color SeparatorDark { get { return _dark ? Color.FromArgb(46, 49, 53) : Color.FromArgb(224, 225, 230); } }
        public override Color SeparatorLight { get { return ToolStripDropDownBackground; } }
    }

    internal sealed class OrbMenuRenderer : ToolStripProfessionalRenderer {
        private readonly bool _dark;
        public OrbMenuRenderer(bool dark) : base(new OrbMenuColorTable(dark)) {
            _dark = dark;
            RoundedEdges = false;
        }
        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e) {
            e.TextColor = _dark ? Color.FromArgb(237, 238, 240) : Color.FromArgb(28, 32, 36);
            base.OnRenderItemText(e);
        }
        protected override void OnRenderItemCheck(ToolStripItemImageRenderEventArgs e) {
            Rectangle r = e.ImageRectangle;
            using (var bg = new SolidBrush(_dark ? Color.FromArgb(13, 40, 71) : Color.FromArgb(230, 244, 254)))
            using (var pen = new Pen(_dark ? Color.FromArgb(112, 184, 255) : Color.FromArgb(13, 116, 206), 1.8f)) {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                e.Graphics.FillRectangle(bg, r);
                e.Graphics.DrawLines(pen, new[] {
                    new Point(r.Left + 3, r.Top + r.Height / 2),
                    new Point(r.Left + r.Width / 2 - 1, r.Bottom - 4),
                    new Point(r.Right - 3, r.Top + 4)
                });
            }
        }
    }

    internal sealed class OrbOverlayForm : Form {
        [DllImport("user32.dll", SetLastError = true)]
        static extern bool UpdateLayeredWindow(
            IntPtr hwnd,
            IntPtr hdcDst,
            ref POINT_WIN32 pptDst,
            ref SIZE_WIN32 psize,
            IntPtr hdcSrc,
            ref POINT_WIN32 pptSrc,
            int crKey,
            ref BLENDFUNCTION pblend,
            int dwFlags
        );
        [DllImport("user32.dll", SetLastError = true)]
        static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")]
        static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
        [DllImport("user32.dll")]
        static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
        [DllImport("user32.dll")]
        static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")]
        static extern uint GetDpiForWindow(IntPtr hWnd);
        [DllImport("gdi32.dll", SetLastError = true)]
        static extern IntPtr CreateCompatibleDC(IntPtr hDC);
        [DllImport("gdi32.dll", SetLastError = true)]
        static extern bool DeleteDC(IntPtr hdc);
        [DllImport("gdi32.dll", SetLastError = true)]
        static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);
        [DllImport("gdi32.dll", SetLastError = true)]
        static extern bool DeleteObject(IntPtr hObject);

        const int WS_POPUP = unchecked((int)0x80000000);
        const int WS_EX_LAYERED = 0x00080000;
        const int WS_EX_TOOLWINDOW = 0x00000080;
        const int WS_EX_APPWINDOW = 0x00040000;
        const int WM_CLOSE = 0x0010;
        const int WM_DPICHANGED = 0x02E0;
        const int ULW_ALPHA = 0x02;
        const byte AC_SRC_OVER = 0x00;
        const byte AC_SRC_ALPHA = 0x01;
        const uint SWP_NOSIZE = 0x0001;
        const uint SWP_NOMOVE = 0x0002;
        const uint SWP_NOZORDER = 0x0004;
        const uint SWP_NOACTIVATE = 0x0010;

        public const int ORB_DISC_LOGICAL = 48;
        public const int ORB_SHADOW_PAD_LOGICAL = 8;
        public const int ORB_CANVAS_LOGICAL = ORB_DISC_LOGICAL + ORB_SHADOW_PAD_LOGICAL * 2; // 64px
        public const int DOUBLE_CLICK_WINDOW_MS = 240;

        private float _dpiScale = 1.0f;
        private bool _isDark = false;
        private float _ratio = 0.05f;
        private string _health = "safe";
        private bool _activeTurn = false;
        private bool _hovered = false;
        private bool _pressed = false;
        private string _tipText = "";

        private bool _mouseDown = false;
        private bool _dragging = false;
        private Point _dragStartCursor;
        private Point _dragStartLocation;
        private bool _pendingClickActive = false;
        private long _pendingClickStamp = 0;
        private bool _secondDownWithinWindow = false;
        private bool _allowClose = false;
        private Timer _singleClickTimer;
        private ToolTip _toolTip;
        public bool IsMorphing = false;

        public Action OnSingleClick;
        public Action OnDoubleClick;
        public Action OnContextMenuRequested;
        public Action OnCloseRequested;
        public Action<Point> OnDragFinished;

        public OrbOverlayForm(float dpiScale, bool isDark, bool topMost) {
            _dpiScale = Math.Max(1.0f, dpiScale);
            _isDark = isDark;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = topMost;
            Cursor = Cursors.Hand;
            int px = CanvasPx();
            Size = new Size(px, px);

            _singleClickTimer = new Timer { Interval = DOUBLE_CLICK_WINDOW_MS };
            _singleClickTimer.Tick += delegate {
                if (!_pendingClickActive || IsDisposed || IsMorphing || !Visible) {
                    CancelPendingClick();
                    return;
                }
                if (_mouseDown) {
                    // Defer firing while second press is held; OnMouseUp resolves click vs drag vs double-click
                    _singleClickTimer.Stop();
                    return;
                }
                double elapsedMs = ElapsedSincePendingClickMs();
                if (elapsedMs < DOUBLE_CLICK_WINDOW_MS) {
                    int remain = Math.Max(15, (int)Math.Ceiling(DOUBLE_CLICK_WINDOW_MS - elapsedMs));
                    _singleClickTimer.Interval = remain;
                    _singleClickTimer.Start();
                    return;
                }
                CancelPendingClick();
                if (OnSingleClick != null) OnSingleClick();
            };

            _toolTip = new ToolTip {
                AutomaticDelay = 200,
                AutoPopDelay = 5000,
                InitialDelay = 200,
                ReshowDelay = 100,
                ShowAlways = true
            };
        }

        private double ElapsedSincePendingClickMs() {
            if (!_pendingClickActive || _pendingClickStamp == 0) return double.MaxValue;
            return (Stopwatch.GetTimestamp() - _pendingClickStamp) * 1000.0 / Stopwatch.Frequency;
        }

        public void CancelPendingClick() {
            if (_singleClickTimer != null) {
                try { _singleClickTimer.Stop(); } catch {}
            }
            _pendingClickActive = false;
            _pendingClickStamp = 0;
            _secondDownWithinWindow = false;
        }

        public void AllowAndDispose() {
            _allowClose = true;
            CancelPendingClick();
            try { HideOrb(); } catch {}
            try { Dispose(); } catch {}
        }

        public int CanvasPx() {
            return Math.Max(48, (int)Math.Round(ORB_CANVAS_LOGICAL * _dpiScale));
        }

        public int ShadowPadPx() {
            return Math.Max(4, (int)Math.Round(ORB_SHADOW_PAD_LOGICAL * _dpiScale));
        }

        protected override CreateParams CreateParams {
            get {
                var cp = base.CreateParams;
                cp.Style = WS_POPUP;
                cp.ExStyle |= WS_EX_LAYERED | WS_EX_TOOLWINDOW;
                cp.ExStyle &= ~WS_EX_APPWINDOW;
                return cp;
            }
        }

        protected override bool ShowWithoutActivation {
            get { return true; }
        }

        protected override void OnHandleCreated(EventArgs e) {
            base.OnHandleCreated(e);
            RefreshDpiFromWindow();
            RepaintLayered();
        }

        protected override void WndProc(ref Message m) {
            if (m.Msg == WM_CLOSE && !_allowClose) {
                CancelPendingClick();
                if (OnCloseRequested != null) OnCloseRequested();
                m.Result = IntPtr.Zero;
                return;
            }
            if (m.Msg == WM_DPICHANGED) {
                try {
                    long wp = m.WParam.ToInt64();
                    int newDpi = (int)((wp >> 16) & 0xFFFF);
                    if (newDpi < 72) newDpi = (int)(wp & 0xFFFF);
                    if (newDpi >= 72) {
                        _dpiScale = newDpi / 96.0f;
                        int px = CanvasPx();
                        Size = new Size(px, px);
                        RepaintLayered();
                    }
                    m.Result = IntPtr.Zero;
                    return;
                } catch {}
            }
            base.WndProc(ref m);
        }

        private void RefreshDpiFromWindow() {
            if (!IsHandleCreated) return;
            try {
                uint d = GetDpiForWindow(Handle);
                if (d >= 72) {
                    _dpiScale = d / 96.0f;
                    int px = CanvasPx();
                    if (Width != px || Height != px) {
                        Size = new Size(px, px);
                    }
                }
            } catch {}
        }

        public void SetDpiScale(float scale) {
            if (scale >= 0.75f && Math.Abs(scale - _dpiScale) > 0.01f) {
                _dpiScale = scale;
                int px = CanvasPx();
                Size = new Size(px, px);
                if (IsHandleCreated) RepaintLayered();
            }
        }

        public void SetTheme(bool isDark) {
            if (_isDark == isDark) return;
            _isDark = isDark;
            if (IsHandleCreated) RepaintLayered();
        }

        public void SetTopMost(bool topMost) {
            TopMost = topMost;
            if (IsHandleCreated) {
                SetWindowPos(Handle, topMost ? new IntPtr(-1) : new IntPtr(-2), 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
            }
        }

        public void SetTip(string text) {
            _tipText = text ?? "";
            if (_toolTip != null && !IsDisposed && IsHandleCreated) {
                try { _toolTip.SetToolTip(this, _tipText); } catch {}
            }
        }

        public void UpdateTelemetry(float ratio, string health, bool activeTurn, string tipText) {
            float clamped = Math.Max(0.05f, Math.Min(1.0f, ratio));
            string normHealth = string.IsNullOrEmpty(health) ? "safe" : health;
            bool changed =
                Math.Abs(clamped - _ratio) > 0.002f ||
                !string.Equals(normHealth, _health, StringComparison.Ordinal) ||
                activeTurn != _activeTurn;
            _ratio = clamped;
            _health = normHealth;
            _activeTurn = activeTurn;
            if (tipText != null) SetTip(tipText);
            if (changed && IsHandleCreated && Visible) {
                RepaintLayered();
            }
        }

        public void ShowAt(Point loc, bool topMost) {
            TopMost = topMost;
            Location = loc;
            if (!IsHandleCreated) CreateHandle();
            RefreshDpiFromWindow();
            RepaintLayered();
            ShowWindow(Handle, 4); // SW_SHOWNOACTIVATE
            SetWindowPos(Handle, topMost ? new IntPtr(-1) : new IntPtr(-2), loc.X, loc.Y, CanvasPx(), CanvasPx(), SWP_NOACTIVATE);
            Visible = true;
            RepaintLayered();
        }

        public void HideOrb() {
            CancelPendingClick();
            _mouseDown = false;
            _dragging = false;
            _pressed = false;
            _hovered = false;
            if (_toolTip != null && IsHandleCreated) {
                try { _toolTip.Hide(this); } catch {}
            }
            if (IsHandleCreated) {
                ShowWindow(Handle, 0); // SW_HIDE
            }
            Visible = false;
        }

        protected override void OnFormClosing(FormClosingEventArgs e) {
            CancelPendingClick();
            if (!_allowClose && e.CloseReason == CloseReason.UserClosing) {
                e.Cancel = true;
                if (OnCloseRequested != null) OnCloseRequested();
                return;
            }
            base.OnFormClosing(e);
        }

        private Color GetAccentColor() {
            if (_health == "danger") return Color.FromArgb(229, 72, 77);  // Radix Red 9
            if (_health == "warn") return Color.FromArgb(255, 178, 36);   // Radix Amber 9
            return Color.FromArgb(0, 144, 255);                           // Radix Blue 9
        }

        private Color GetWingColor() {
            if (_health == "danger") return Color.FromArgb(254, 235, 236); // Radix Red 3
            if (_health == "warn") return Color.FromArgb(255, 247, 194);   // Radix Amber 3
            return Color.FromArgb(213, 239, 255);                          // Radix Blue 4
        }

        private Bitmap RenderOrbBitmap(int canvasPx) {
            var bmp = new Bitmap(canvasPx, canvasPx, PixelFormat.Format32bppPArgb);
            using (var g = Graphics.FromImage(bmp)) {
                g.SmoothingMode = SmoothingMode.HighQuality;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.CompositingQuality = CompositingQuality.HighQuality;
                g.Clear(Color.Transparent);

                float s = canvasPx / (float)ORB_CANVAS_LOGICAL;
                g.ScaleTransform(s, s);

                if (_pressed) {
                    g.TranslateTransform(32f, 32f);
                    g.ScaleTransform(0.95f, 0.95f);
                    g.TranslateTransform(-32f, -32f);
                }

                // 1. Soft multi-layer elevation shadow (zero hard square edge)
                int[] alphas = _isDark ? new[] { 20, 34, 52 } : new[] { 10, 18, 28 };
                float[] radii = new[] { 26.8f, 25.5f, 24.4f };
                float[] yOffs = new[] { 2.4f, 1.8f, 1.2f };
                for (int i = 0; i < 3; i++) {
                    using (var sh = new SolidBrush(Color.FromArgb(alphas[i], 17, 17, 19))) {
                        float r = radii[i];
                        g.FillEllipse(sh, 32f - r, 32f + yOffs[i] - r, r * 2f, r * 2f);
                    }
                }

                // 2. 48px circular card surface (Radix Slate 1 light / Slate 2 dark)
                Color discFill = _isDark ? Color.FromArgb(24, 25, 27) : Color.FromArgb(252, 252, 253);
                Color accent = GetAccentColor();
                Color borderColor = (_hovered || _activeTurn)
                    ? accent
                    : (_isDark ? Color.FromArgb(67, 72, 78) : Color.FromArgb(205, 206, 214));

                using (var fillBrush = new SolidBrush(discFill)) {
                    g.FillEllipse(fillBrush, 8f, 8f, 48f, 48f);
                }
                using (var borderPen = new Pen(borderColor, (_hovered || _activeTurn) ? 1.35f : 1.0f)) {
                    g.DrawEllipse(borderPen, 8.5f, 8.5f, 47f, 47f);
                }

                // 3. Outer circular telemetry progress track & arc (centered at 32,32, r=19.2)
                Color trackColor = _isDark ? Color.FromArgb(46, 49, 53) : Color.FromArgb(224, 225, 230);
                RectangleF ringRect = new RectangleF(12.8f, 12.8f, 38.4f, 38.4f);
                using (var trackPen = new Pen(trackColor, 2.6f)) {
                    g.DrawEllipse(trackPen, ringRect);
                }
                float sweep = Math.Max(0.05f, Math.Min(1.0f, _ratio)) * 360f;
                using (var progPen = new Pen(accent, 2.6f)) {
                    progPen.StartCap = LineCap.Round;
                    progPen.EndCap = LineCap.Round;
                    g.DrawArc(progPen, ringRect, -90f, sweep);
                }

                // 4. Center 20x20 Antigravity Core Prism brand mark (centered at 32,32)
                float bx = 22f;
                float by = 22f;
                using (var bgBrush = new SolidBrush(accent))
                using (var path = new GraphicsPath()) {
                    float r = 5f;
                    float d = r * 2f;
                    path.AddArc(bx + 1f, by + 1f, d, d, 180, 90);
                    path.AddArc(bx + 19f - d, by + 1f, d, d, 270, 90);
                    path.AddArc(bx + 19f - d, by + 19f - d, d, d, 0, 90);
                    path.AddArc(bx + 1f, by + 19f - d, d, d, 90, 90);
                    path.CloseFigure();
                    g.FillPath(bgBrush, path);
                }

                PointF[] diamond = new[] {
                    new PointF(bx + 10f, by + 4f),
                    new PointF(bx + 15f, by + 8f),
                    new PointF(bx + 10f, by + 12f),
                    new PointF(bx + 5f, by + 8f)
                };
                using (var whiteBrush = new SolidBrush(Color.White)) {
                    g.FillPolygon(whiteBrush, diamond);
                }
                using (var wingPen = new Pen(GetWingColor(), 2.0f)) {
                    wingPen.StartCap = LineCap.Round;
                    wingPen.EndCap = LineCap.Round;
                    wingPen.LineJoin = LineJoin.Round;
                    g.DrawLines(wingPen, new[] {
                        new PointF(bx + 5f, by + 13f),
                        new PointF(bx + 10f, by + 16f),
                        new PointF(bx + 15f, by + 13f)
                    });
                }
            }
            return bmp;
        }

        public void RepaintLayered() {
            if (IsDisposed || !IsHandleCreated || IsMorphing) return;
            int px = CanvasPx();
            CommitLayeredBitmap(RenderOrbBitmap(px), Left, Top, px, px, 255);
        }

        private static GraphicsPath CreateRoundedRectPath(float x, float y, float w, float h, float radius) {
            var path = new GraphicsPath();
            float r = Math.Max(0.5f, Math.Min(radius, Math.Min(w, h) * 0.5f));
            float d = r * 2f;
            path.AddArc(x, y, d, d, 180, 90);
            path.AddArc(x + w - d, y, d, d, 270, 90);
            path.AddArc(x + w - d, y + h - d, d, d, 0, 90);
            path.AddArc(x, y + h - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        private static int LerpByte(int a, int b, float t) {
            return Math.Max(0, Math.Min(255, (int)Math.Round(a + (b - a) * t)));
        }

        internal Bitmap RenderMorphBitmap(float bodyWLogical, float bodyHLogical, float radiusLogical, float morphT) {
            float t = Math.Max(0f, Math.Min(1f, morphT));
            float pad = ORB_SHADOW_PAD_LOGICAL;
            float totalW = bodyWLogical + pad * 2f;
            float totalH = bodyHLogical + pad * 2f;
            int pxW = Math.Max(48, (int)Math.Ceiling(totalW * _dpiScale));
            int pxH = Math.Max(48, (int)Math.Ceiling(totalH * _dpiScale));

            var bmp = new Bitmap(pxW, pxH, PixelFormat.Format32bppPArgb);
            using (var g = Graphics.FromImage(bmp)) {
                g.SmoothingMode = SmoothingMode.HighQuality;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.CompositingQuality = CompositingQuality.HighQuality;
                g.Clear(Color.Transparent);
                g.ScaleTransform(_dpiScale, _dpiScale);

                // 1. Soft morphing elevation shadow
                int[] alphas = _isDark ? new[] { 18, 30, 46 } : new[] { 9, 16, 25 };
                float[] expands = new[] { 2.6f, 1.5f, 0.5f };
                float[] yOffs = new[] { 2.4f, 1.7f, 1.1f };
                for (int i = 0; i < 3; i++) {
                    float ex = expands[i];
                    using (var shPath = CreateRoundedRectPath(
                        pad - ex,
                        pad + yOffs[i] - ex,
                        bodyWLogical + ex * 2f,
                        bodyHLogical + ex * 2f,
                        radiusLogical + ex))
                    using (var shBrush = new SolidBrush(Color.FromArgb(alphas[i], 17, 17, 19))) {
                        g.FillPath(shBrush, shPath);
                    }
                }

                // 2. Morphing surface pill (Orb card -> MiniBar surface)
                Color surfaceFill = _isDark
                    ? Color.FromArgb(24, 25, 27)
                    : Color.FromArgb(
                        LerpByte(252, 249, t),
                        LerpByte(252, 249, t),
                        LerpByte(253, 251, t)
                    );
                Color accent = GetAccentColor();
                Color borderColor = _isDark ? Color.FromArgb(67, 72, 78) : Color.FromArgb(205, 206, 214);

                using (var pillPath = CreateRoundedRectPath(pad, pad, bodyWLogical, bodyHLogical, radiusLogical))
                using (var fillBrush = new SolidBrush(surfaceFill)) {
                    g.FillPath(fillBrush, pillPath);
                }
                using (var borderPath = CreateRoundedRectPath(pad + 0.5f, pad + 0.5f, bodyWLogical - 1f, bodyHLogical - 1f, Math.Max(0.5f, radiusLogical - 0.5f)))
                using (var borderPen = new Pen(borderColor, 1.0f)) {
                    g.DrawPath(borderPen, borderPath);
                }

                // 3. Circular telemetry ring dissolves smoothly as Orb stretches into MiniBar
                float ringVis = Math.Max(0f, Math.Min(1f, 1f - t * 2.6f));
                if (ringVis > 0.02f) {
                    int aTrack = (int)Math.Round(255 * ringVis);
                    Color baseTrack = _isDark ? Color.FromArgb(46, 49, 53) : Color.FromArgb(224, 225, 230);
                    Color trackC = Color.FromArgb(aTrack, baseTrack.R, baseTrack.G, baseTrack.B);
                    Color progC = Color.FromArgb(aTrack, accent.R, accent.G, accent.B);
                    float cx = pad + bodyWLogical * 0.5f;
                    float cy = pad + bodyHLogical * 0.5f;
                    float ringD = 38.4f;
                    RectangleF ringRect = new RectangleF(cx - ringD * 0.5f, cy - ringD * 0.5f, ringD, ringD);
                    using (var trackPen = new Pen(trackC, 2.6f)) {
                        g.DrawEllipse(trackPen, ringRect);
                    }
                    float sweep = Math.Max(0.05f, Math.Min(1.0f, _ratio)) * 360f;
                    using (var progPen = new Pen(progC, 2.6f)) {
                        progPen.StartCap = LineCap.Round;
                        progPen.EndCap = LineCap.Round;
                        g.DrawArc(progPen, ringRect, -90f, sweep);
                    }
                }

                // 4. Brand Prism Logo glides from Orb center to MiniBar left slot (x = pad + 12 + 9)
                float logoSize = 20f + (18f - 20f) * t;
                float startCenterX = pad + bodyWLogical * 0.5f;
                float endCenterX = pad + 12f + logoSize * 0.5f;
                float logoCx = startCenterX + (endCenterX - startCenterX) * t;
                float logoCy = pad + bodyHLogical * 0.5f;
                float scaleLogo = logoSize / 20f;

                var state = g.Save();
                g.TranslateTransform(logoCx - logoSize * 0.5f, logoCy - logoSize * 0.5f);
                g.ScaleTransform(scaleLogo, scaleLogo);
                using (var bgBrush = new SolidBrush(accent))
                using (var path = CreateRoundedRectPath(1f, 1f, 18f, 18f, 5f)) {
                    g.FillPath(bgBrush, path);
                }
                PointF[] diamond = new[] {
                    new PointF(10f, 4f),
                    new PointF(15f, 8f),
                    new PointF(10f, 12f),
                    new PointF(5f, 8f)
                };
                using (var whiteBrush = new SolidBrush(Color.White)) {
                    g.FillPolygon(whiteBrush, diamond);
                }
                using (var wingPen = new Pen(GetWingColor(), 2.0f)) {
                    wingPen.StartCap = LineCap.Round;
                    wingPen.EndCap = LineCap.Round;
                    wingPen.LineJoin = LineJoin.Round;
                    g.DrawLines(wingPen, new[] {
                        new PointF(5f, 13f),
                        new PointF(10f, 16f),
                        new PointF(15f, 13f)
                    });
                }
                g.Restore(state);
            }
            return bmp;
        }

        public void PaintMorphFrame(int bodyX, int bodyY, int bodyW, int bodyH, float radiusLogical, float morphT, byte constAlpha, bool topMost) {
            if (IsDisposed) return;
            if (!IsHandleCreated) CreateHandle();
            int padPx = ShadowPadPx();
            float wLog = Math.Max(32f, bodyW / _dpiScale);
            float hLog = Math.Max(28f, bodyH / _dpiScale);
            using (var bmp = RenderMorphBitmap(wLog, hLog, radiusLogical, morphT)) {
                int dstX = bodyX - padPx;
                int dstY = bodyY - padPx;
                if (!Visible) {
                    ShowWindow(Handle, 4); // SW_SHOWNOACTIVATE
                    Visible = true;
                }
                CommitLayeredBitmap(bmp, dstX, dstY, bmp.Width, bmp.Height, constAlpha);
                SetWindowPos(Handle, topMost ? new IntPtr(-1) : new IntPtr(-2), dstX, dstY, bmp.Width, bmp.Height, SWP_NOACTIVATE);
            }
        }

        private void CommitLayeredBitmap(Bitmap bmp, int x, int y, int w, int h, byte constAlpha) {
            if (bmp == null || IsDisposed || !IsHandleCreated) return;
            IntPtr screenDc = IntPtr.Zero;
            IntPtr memDc = IntPtr.Zero;
            IntPtr hBitmap = IntPtr.Zero;
            IntPtr oldBitmap = IntPtr.Zero;
            try {
                screenDc = GetDC(IntPtr.Zero);
                memDc = CreateCompatibleDC(screenDc);
                hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
                oldBitmap = SelectObject(memDc, hBitmap);

                var size = new SIZE_WIN32 { cx = w, cy = h };
                var ptSrc = new POINT_WIN32 { X = 0, Y = 0 };
                var ptDst = new POINT_WIN32 { X = x, Y = y };
                var blend = new BLENDFUNCTION {
                    BlendOp = AC_SRC_OVER,
                    BlendFlags = 0,
                    SourceConstantAlpha = constAlpha,
                    AlphaFormat = AC_SRC_ALPHA
                };
                UpdateLayeredWindow(Handle, screenDc, ref ptDst, ref size, memDc, ref ptSrc, 0, ref blend, ULW_ALPHA);
            } catch {}
            finally {
                if (oldBitmap != IntPtr.Zero && memDc != IntPtr.Zero) SelectObject(memDc, oldBitmap);
                if (hBitmap != IntPtr.Zero) DeleteObject(hBitmap);
                if (memDc != IntPtr.Zero) DeleteDC(memDc);
                if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
            }
        }

        protected override void OnMouseEnter(EventArgs e) {
            base.OnMouseEnter(e);
            if (IsMorphing) return;
            _hovered = true;
            RepaintLayered();
        }

        protected override void OnMouseLeave(EventArgs e) {
            base.OnMouseLeave(e);
            if (IsMorphing) return;
            _hovered = false;
            if (!_mouseDown) {
                _pressed = false;
            }
            RepaintLayered();
        }

        protected override void OnMouseDown(MouseEventArgs e) {
            base.OnMouseDown(e);
            if (IsMorphing) return;
            if (e.Button == MouseButtons.Right) {
                CancelPendingClick();
                return;
            }
            if (e.Button == MouseButtons.Left) {
                _mouseDown = true;
                _dragging = false;
                _pressed = true;
                _secondDownWithinWindow = _pendingClickActive && ElapsedSincePendingClickMs() <= DOUBLE_CLICK_WINDOW_MS;
                _dragStartCursor = Cursor.Position;
                _dragStartLocation = Location;
                Capture = true;
                RepaintLayered();
            }
        }

        protected override void OnMouseCaptureChanged(EventArgs e) {
            base.OnMouseCaptureChanged(e);
            if (!Capture && _mouseDown) {
                _mouseDown = false;
                _dragging = false;
                _pressed = false;
                Cursor = Cursors.Hand;
                CancelPendingClick();
                RepaintLayered();
            }
        }

        protected override void OnMouseMove(MouseEventArgs e) {
            base.OnMouseMove(e);
            if (IsMorphing || !_mouseDown) return;
            Point cur = Cursor.Position;
            int dx = cur.X - _dragStartCursor.X;
            int dy = cur.Y - _dragStartCursor.Y;
            if (!_dragging) {
                int threshold = Math.Max(4, (int)Math.Round(4 * _dpiScale));
                if (dx * dx + dy * dy < threshold * threshold) return;
                _dragging = true;
                CancelPendingClick();
                Cursor = Cursors.SizeAll;
                if (_toolTip != null && IsHandleCreated) {
                    try { _toolTip.Hide(this); } catch {}
                }
            }
            int nx = _dragStartLocation.X + dx;
            int ny = _dragStartLocation.Y + dy;
            SetWindowPos(Handle, IntPtr.Zero, nx, ny, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        }

        protected override void OnMouseUp(MouseEventArgs e) {
            base.OnMouseUp(e);
            if (IsMorphing) return;
            if (e.Button == MouseButtons.Right) {
                CancelPendingClick();
                if (OnContextMenuRequested != null) OnContextMenuRequested();
                return;
            }
            if (e.Button != MouseButtons.Left || !_mouseDown) return;
            bool wasDragging = _dragging;
            bool secondDownEligible = _secondDownWithinWindow;
            _mouseDown = false;
            _dragging = false;
            _pressed = false;
            _secondDownWithinWindow = false;
            Capture = false;
            Cursor = Cursors.Hand;
            RepaintLayered();

            if (wasDragging) {
                CancelPendingClick();
                if (OnDragFinished != null) OnDragFinished(Location);
                return;
            }

            if (_pendingClickActive && (secondDownEligible || ElapsedSincePendingClickMs() <= DOUBLE_CLICK_WINDOW_MS)) {
                CancelPendingClick();
                if (OnDoubleClick != null) OnDoubleClick();
            } else {
                _pendingClickActive = true;
                _pendingClickStamp = Stopwatch.GetTimestamp();
                _singleClickTimer.Stop();
                _singleClickTimer.Interval = DOUBLE_CLICK_WINDOW_MS;
                _singleClickTimer.Start();
            }
        }

        protected override void Dispose(bool disposing) {
            if (disposing) {
                CancelPendingClick();
                if (_singleClickTimer != null) {
                    try { _singleClickTimer.Stop(); _singleClickTimer.Dispose(); } catch {}
                    _singleClickTimer = null;
                }
                if (_toolTip != null) {
                    try { _toolTip.Dispose(); } catch {}
                    _toolTip = null;
                }
            }
            base.Dispose(disposing);
        }
    }

    public class FloatingForm : Form,
        ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler,
        ICoreWebView2CreateCoreWebView2ControllerCompletedHandler,
        ICoreWebView2WebMessageReceivedEventHandler,
        ICoreWebView2NavigationCompletedEventHandler {

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr LoadLibrary(string path);
        [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
        static extern IntPtr GetProcAddress(IntPtr hModule, string procName);
        [DllImport("kernel32.dll")]
        static extern IntPtr GetConsoleWindow();
        [DllImport("kernel32.dll")]
        static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")]
        static extern bool ReleaseCapture();
        [DllImport("user32.dll")]
        static extern IntPtr WindowFromPoint(Point p);
        [DllImport("user32.dll")]
        static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")]
        static extern IntPtr PostMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")]
        static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")]
        static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
        [DllImport("user32.dll")]
        static extern bool GetCursorPos(out Point lpPoint);
        [DllImport("user32.dll")]
        static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")]
        static extern bool DestroyIcon(IntPtr hIcon);
        [DllImport("user32.dll")]
        static extern int GetSystemMetrics(int nIndex);
        [DllImport("user32.dll")]
        static extern uint GetDpiForSystem();
        [DllImport("user32.dll")]
        static extern uint GetDpiForWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        static extern IntPtr MonitorFromPoint(Point pt, uint dwFlags);
        [DllImport("shcore.dll")]
        static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
        [DllImport("user32.dll")]
        static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")]
        static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
        [DllImport("user32.dll")]
        static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
        [DllImport("user32.dll")]
        static extern int SetWindowRgn(IntPtr hWnd, IntPtr hRgn, bool bRedraw);
        [DllImport("user32.dll")]
        static extern int GetWindowLong(IntPtr hWnd, int nIndex);
        [DllImport("user32.dll")]
        static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
        [DllImport("user32.dll")]
        static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);
        [DllImport("gdi32.dll")]
        static extern IntPtr CreateEllipticRgn(int nLeftRect, int nTopRect, int nRightRect, int nBottomRect);
        [DllImport("gdi32.dll")]
        static extern bool DeleteObject(IntPtr hObject);
        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);
        [DllImport("dwmapi.dll")]
        static extern int DwmExtendFrameIntoClientArea(IntPtr hwnd, ref MARGINS margins);
        [DllImport("dwmapi.dll")]
        static extern int DwmFlush();
        [DllImport("winmm.dll")]
        static extern uint timeBeginPeriod(uint uPeriod);
        [DllImport("winmm.dll")]
        static extern uint timeEndPeriod(uint uPeriod);
        [DllImport("user32.dll", SetLastError = true)]
        static extern bool SystemParametersInfo(uint uiAction, uint uiParam, out bool pvParam, uint fWinIni);

        [StructLayout(LayoutKind.Sequential)]
        public struct NCCALCSIZE_PARAMS {
            public RECT rgrc0;
            public RECT rgrc1;
            public RECT rgrc2;
            public IntPtr lppos;
        }

        [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
        delegate int CreateEnvInternalDel(
            bool checkRunning,
            int runtimeType,
            string userDataFolder,
            IntPtr options,
            [MarshalAs(UnmanagedType.Interface)] ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler handler
        );

        const int WM_CANCELMODE = 0x001F;
        const int WM_GETMINMAXINFO = 0x0024;
        const int WM_NCCALCSIZE = 0x0083;
        const int WM_NCLBUTTONDOWN = 0x00A1;
        const int WM_SYSCOMMAND = 0x0112;
        const int WM_ENTERSIZEMOVE = 0x0231;
        const int WM_EXITSIZEMOVE = 0x0232;
        const int WM_DPICHANGED = 0x02E0;
        const int SC_MINIMIZE = 0xF020;

        const int HTCAPTION = 2;
        const int HTLEFT = 10;
        const int HTRIGHT = 11;
        const int HTTOPLEFT = 13;
        const int HTTOPRIGHT = 14;
        const int HTBOTTOMLEFT = 16;
        const int HTBOTTOMRIGHT = 17;

        const int WS_THICKFRAME = 0x00040000;
        const int WS_MINIMIZEBOX = 0x00020000;
        const int WS_MAXIMIZEBOX = 0x00010000;
        const int WS_EX_TOOLWINDOW = 0x00000080;
        const int WS_EX_LAYERED = 0x00080000;
        const int WS_EX_APPWINDOW = 0x00040000;
        const int GWL_EXSTYLE = -20;
        const uint LWA_ALPHA = 0x02;

        const uint SWP_NOSIZE = 0x0001;
        const uint SWP_NOMOVE = 0x0002;
        const uint SWP_NOZORDER = 0x0004;
        const uint SWP_NOACTIVATE = 0x0010;
        const uint SWP_FRAMECHANGED = 0x0020;
        const uint SWP_SHOWWINDOW = 0x0040;

        const int SM_CXSIZEFRAME = 32;
        const int SM_CYSIZEFRAME = 33;
        const int SM_CXPADDEDBORDER = 92;

        const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        const int DWMWCP_DONOTROUND = 1;
        const int DWMWCP_ROUND = 2;
        const uint SPI_GETCLIENTAREAANIMATION = 0x1042;
        const uint MONITOR_DEFAULTTONEAREST = 2;
        const int MDT_EFFECTIVE_DPI = 0;

        const int MIN_SHARED_LOGICAL_WIDTH = 360;
        const int MAX_SHARED_LOGICAL_WIDTH = 1600;
        const int MIN_CONSOLE_LOGICAL_HEIGHT = 460;
        const int DEFAULT_MINIBAR_LOGICAL_HEIGHT = 40;
        const int ORB_LOGICAL_PX = 48;

        private string _url;
        private readonly string _userDataDir;
        private readonly string _focusEventPrefix;
        private bool _isDark;
        private readonly int _logicalW;
        private readonly int _logicalH;
        private readonly int _initPosX;
        private readonly int _initPosY;
        private readonly WindowMode _initialMode;
        private readonly bool _initialMaximized;

        private float _dpiScale = 1.0f;
        private WindowMode _windowMode = WindowMode.Console;
        private int _sharedWidth = 460;
        private int _expandedHeight = 720;
        private int _sharedLogicalWidth = 460;
        private int _expandedLogicalHeight = 720;
        private int _miniBarLogicalHeight = DEFAULT_MINIBAR_LOGICAL_HEIGHT;
        private Point _savedConsoleLocation;
        private bool _hasSavedConsoleLocation = false;
        private Point _savedMiniBarLocation;
        private bool _hasSavedMiniBarLocation = false;
        private Point _orbLocation;
        private bool _hasOrbLocation = false;
        private bool _orbAnchorRight = false;
        private bool _inModeTransition = false;
        private bool _inSizeMove = false;
        private bool _closingStateEmitted = false;

        private RECT _lastSyncedRect;
        private bool _hasSyncedRect = false;
        private ICoreWebView2Controller _controller;
        private ICoreWebView2 _webview;
        private IntPtr _hIcon = IntPtr.Zero;
        private System.Threading.EventWaitHandle _focusEvent;
        private System.Threading.RegisteredWaitHandle _focusWaitHandle;
        private ContextMenuStrip _orbMenu;
        private ToolStripMenuItem _orbMenuPinItem;
        private ToolTip _orbToolTip;
        private string _orbTipText = "";
        private OrbOverlayForm _orbForm;
        private float _orbRatio = 0.05f;
        private string _orbHealth = "safe";
        private bool _orbActiveTurn = false;
        private Timer _morphTimer;
        private int _animGeneration = 0;
        private volatile bool _isAnimatingRect = false;
        private bool _consoleExpandedUpward = false;
        private int _consoleExpandAnchorBottom = 0;
        private bool _formLayeredActive = false;
        private Timer _closeFallbackTimer;

        public static void EnableDpiAwareness() {
            try {
                if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) {
                    SetProcessDPIAware();
                }
            } catch {
                try { SetProcessDPIAware(); } catch {}
            }
        }

        public static void HideHostConsole() {
            try {
                IntPtr con = GetConsoleWindow();
                if (con != IntPtr.Zero) ShowWindow(con, 0);
            } catch {}
        }

        public FloatingForm(string url, int width, int height, int posX, int posY, bool topMost, bool isDark, string userDataDir)
            : this(url, width, height, posX, posY, topMost, isDark, userDataDir, "console", -99999, -99999, -99999, -99999, false) {
        }

        public FloatingForm(string url, int width, int height, int posX, int posY, bool topMost, bool isDark, string userDataDir, string initialMode, int orbX, int orbY)
            : this(url, width, height, posX, posY, topMost, isDark, userDataDir, initialMode, orbX, orbY, -99999, -99999, false) {
        }

        public FloatingForm(string url, int width, int height, int posX, int posY, bool topMost, bool isDark, string userDataDir, string initialMode, int orbX, int orbY, int miniBarX, int miniBarY, bool initialMaximized)
            : this(url, width, height, posX, posY, topMost, isDark, userDataDir, initialMode, orbX, orbY, miniBarX, miniBarY, initialMaximized, @"Local\ContextCacheFocus_") {
        }

        public FloatingForm(string url, int width, int height, int posX, int posY, bool topMost, bool isDark, string userDataDir, string initialMode, int orbX, int orbY, int miniBarX, int miniBarY, bool initialMaximized, string focusEventPrefix) {
            _url = url;
            _isDark = isDark;
            _userDataDir = userDataDir;
            _focusEventPrefix = string.IsNullOrWhiteSpace(focusEventPrefix) ? @"Local\ContextCacheFocus_" : focusEventPrefix;
            _logicalW = Math.Max(MIN_SHARED_LOGICAL_WIDTH, Math.Min(MAX_SHARED_LOGICAL_WIDTH, width));
            _logicalH = Math.Max(MIN_CONSOLE_LOGICAL_HEIGHT, Math.Min(1200, height));
            _sharedLogicalWidth = _logicalW;
            _expandedLogicalHeight = _logicalH;
            _initPosX = posX;
            _initPosY = posY;
            _initialMode = ParseWindowMode(initialMode);
            _initialMaximized = initialMaximized;

            if (posX > -90000 && posY > -90000) {
                _savedConsoleLocation = new Point(posX, posY);
                _hasSavedConsoleLocation = true;
            }
            if (miniBarX > -90000 && miniBarY > -90000) {
                _savedMiniBarLocation = new Point(miniBarX, miniBarY);
                _hasSavedMiniBarLocation = true;
            }
            if (orbX > -90000 && orbY > -90000) {
                _orbLocation = new Point(orbX, orbY);
                _hasOrbLocation = true;
            }

            Text = "Context Cache & Telemetry";
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            TopMost = topMost;
            ShowInTaskbar = false;
            MinimumSize = Size.Empty;
            BackColor = GetThemeBackColor(_isDark);
            Icon = CreateBrandIcon();

            int anchorX = -99999;
            int anchorY = -99999;
            if (_initialMode == WindowMode.Orb && _hasOrbLocation) {
                anchorX = _orbLocation.X;
                anchorY = _orbLocation.Y;
            } else if (_initialMode == WindowMode.MiniBar && _hasSavedMiniBarLocation) {
                anchorX = _savedMiniBarLocation.X;
                anchorY = _savedMiniBarLocation.Y;
            } else if (_hasSavedConsoleLocation) {
                anchorX = _savedConsoleLocation.X;
                anchorY = _savedConsoleLocation.Y;
            } else if (_hasSavedMiniBarLocation) {
                anchorX = _savedMiniBarLocation.X;
                anchorY = _savedMiniBarLocation.Y;
            }

            _dpiScale = ResolveDpiScaleForPoint(anchorX, anchorY);

            int initW = (int)Math.Round(_sharedLogicalWidth * _dpiScale);
            int initH = (int)Math.Round(_expandedLogicalHeight * _dpiScale);
            int probeH = _initialMode == WindowMode.MiniBar ? MiniBarHeightPx() : initH;

            Rectangle wa = ResolveInitialWorkingArea(anchorX, anchorY, initW, probeH);
            if (initW > wa.Width) initW = Math.Max(MinSharedWidthPx(), wa.Width);
            if (initH > wa.Height) initH = Math.Max(MinConsoleHeightPx(), wa.Height);

            _sharedWidth = Math.Max(MinSharedWidthPx(), initW);
            _expandedHeight = Math.Max(MinConsoleHeightPx(), initH);

            if (_initialMode == WindowMode.MiniBar) {
                _windowMode = WindowMode.MiniBar;
                int barH = MiniBarHeightPx();
                Width = _sharedWidth;
                Height = barH;
                if (_hasSavedMiniBarLocation) {
                    Location = ClampToWorkingArea(_savedMiniBarLocation.X, _savedMiniBarLocation.Y, Width, Height);
                } else if (_hasSavedConsoleLocation) {
                    Location = ClampToWorkingArea(_savedConsoleLocation.X, _savedConsoleLocation.Y, Width, Height);
                } else {
                    int minX = wa.Left + 24;
                    Location = new Point(Math.Max(minX, wa.Right - Width - 48), wa.Top + 16);
                }
                _savedMiniBarLocation = Location;
                _hasSavedMiniBarLocation = true;
            } else {
                _windowMode = WindowMode.Console;
                Width = _sharedWidth;
                Height = _expandedHeight;
                if (_hasSavedConsoleLocation) {
                    Location = ClampToWorkingArea(_savedConsoleLocation.X, _savedConsoleLocation.Y, Width, Height);
                } else if (_hasSavedMiniBarLocation) {
                    Location = ClampToWorkingArea(_savedMiniBarLocation.X, _savedMiniBarLocation.Y, Width, Height);
                } else {
                    int minX = wa.Left + 24;
                    int maxY = Math.Max(wa.Top + 24, wa.Bottom - Height - 24);
                    Location = new Point(Math.Max(minX, wa.Right - Width - 48), Math.Min(maxY, wa.Top + 56));
                }
                _savedConsoleLocation = Location;
                _hasSavedConsoleLocation = true;
            }

            _orbToolTip = new ToolTip {
                AutomaticDelay = 250,
                AutoPopDelay = 5000,
                InitialDelay = 250,
                ReshowDelay = 120,
                ShowAlways = true
            };
        }

        private static float ResolveDpiScaleForPoint(int x, int y) {
            if (x > -90000 && y > -90000) {
                try {
                    IntPtr hMon = MonitorFromPoint(new Point(x, y), MONITOR_DEFAULTTONEAREST);
                    if (hMon != IntPtr.Zero) {
                        uint dx, dy;
                        if (GetDpiForMonitor(hMon, MDT_EFFECTIVE_DPI, out dx, out dy) == 0 && dx >= 72) {
                            return dx / 96.0f;
                        }
                    }
                } catch {}
            }
            float scale = 1.0f;
            try {
                uint sysDpi = GetDpiForSystem();
                if (sysDpi >= 96) scale = sysDpi / 96.0f;
            } catch {}
            if (scale <= 1.01f) {
                try {
                    using (var g = Graphics.FromHwnd(IntPtr.Zero)) {
                        scale = Math.Max(1.0f, g.DpiX / 96.0f);
                    }
                } catch {}
            }
            return scale;
        }

        private static WindowMode ParseWindowMode(string mode) {
            if (string.IsNullOrEmpty(mode)) return WindowMode.Console;
            string m = mode.Trim().ToLowerInvariant();
            if (m == "minibar") return WindowMode.MiniBar;
            if (m == "orb") return WindowMode.Orb;
            return WindowMode.Console;
        }

        private static Color GetThemeBackColor(bool dark) {
            return dark ? Color.FromArgb(17, 17, 19) : Color.FromArgb(249, 249, 251);
        }

        private static COREWEBVIEW2_COLOR GetWebViewThemeColor(bool dark) {
            if (dark) {
                return new COREWEBVIEW2_COLOR { A = 255, R = 17, G = 17, B = 19 };
            }
            return new COREWEBVIEW2_COLOR { A = 255, R = 249, G = 249, B = 251 };
        }

        private int MinSharedWidthPx() {
            return Math.Max(240, (int)Math.Round(MIN_SHARED_LOGICAL_WIDTH * _dpiScale));
        }

        private int MinConsoleHeightPx() {
            return Math.Max(320, (int)Math.Round(MIN_CONSOLE_LOGICAL_HEIGHT * _dpiScale));
        }

        private int OrbPx() {
            return Math.Max(32, (int)Math.Round(ORB_LOGICAL_PX * _dpiScale));
        }

        private int MiniBarHeightPx() {
            return Math.Max(28, (int)Math.Round(_miniBarLogicalHeight * _dpiScale));
        }

        private static Rectangle ResolveInitialWorkingArea(int posX, int posY, int w, int h) {
            try {
                if (posX > -90000 && posY > -90000) {
                    Rectangle r = Screen.FromPoint(new Point(posX + w / 2, posY + h / 2)).WorkingArea;
                    if (r.Width > 0 && r.Height > 0) return r;
                }
            } catch {}
            return Screen.PrimaryScreen != null ? Screen.PrimaryScreen.WorkingArea : new Rectangle(0, 0, 1440, 900);
        }

        private Rectangle GetCurrentWorkingArea() {
            try {
                Screen s = IsHandleCreated ? Screen.FromHandle(Handle) : Screen.FromControl(this);
                if (s != null && s.WorkingArea.Width > 0 && s.WorkingArea.Height > 0) {
                    return s.WorkingArea;
                }
            } catch {}
            return Screen.PrimaryScreen != null ? Screen.PrimaryScreen.WorkingArea : new Rectangle(0, 0, 1440, 900);
        }

        private Rectangle GetWorkingAreaForPoint(int px, int py) {
            try {
                Rectangle r = Screen.FromPoint(new Point(px, py)).WorkingArea;
                if (r.Width > 0 && r.Height > 0) return r;
            } catch {}
            return GetCurrentWorkingArea();
        }

        private Point ClampToWorkingArea(int x, int y, int w, int h) {
            Rectangle wa;
            try {
                wa = Screen.FromPoint(new Point(x + w / 2, y + h / 2)).WorkingArea;
            } catch {
                wa = GetCurrentWorkingArea();
            }
            if (wa.Width <= 0 || wa.Height <= 0) {
                wa = new Rectangle(0, 0, 1440, 900);
            }
            // Allow flush edge docking (margin = 0) while clamping disconnected/off-screen coordinates back into view
            int minX = wa.Left;
            int maxX = Math.Max(minX, wa.Right - w);
            int minY = wa.Top;
            int maxY = Math.Max(minY, wa.Bottom - h);
            int cx = Math.Max(minX, Math.Min(maxX, x));
            int cy = Math.Max(minY, Math.Min(maxY, y));
            return new Point(cx, cy);
        }

        private static IntPtr MakePointsLParam(Point pt) {
            int xy = unchecked((int)((pt.X & 0xFFFF) | ((pt.Y & 0xFFFF) << 16)));
            return new IntPtr(xy);
        }

        private void BeginNativeNcInteraction(int hitTest) {
            if (WindowState == FormWindowState.Maximized && hitTest != HTCAPTION) return;
            if (_windowMode == WindowMode.Orb && hitTest != HTCAPTION) return;
            if (_windowMode == WindowMode.MiniBar && hitTest != HTCAPTION) {
                if (hitTest == HTTOPLEFT || hitTest == HTBOTTOMLEFT) hitTest = HTLEFT;
                else if (hitTest == HTTOPRIGHT || hitTest == HTBOTTOMRIGHT) hitTest = HTRIGHT;
                else if (hitTest != HTLEFT && hitTest != HTRIGHT) return;
            }

            int finalHitTest = hitTest;
            BeginInvoke((MethodInvoker)delegate {
                if (IsDisposed || !IsHandleCreated) return;
                Point pt;
                if (!GetCursorPos(out pt)) return;
                IntPtr child = WindowFromPoint(pt);
                if (child != IntPtr.Zero && child != Handle) {
                    uint pid;
                    uint childTid = GetWindowThreadProcessId(child, out pid);
                    uint curTid = GetCurrentThreadId();
                    if (childTid != 0 && childTid != curTid) {
                        AttachThreadInput(curTid, childTid, true);
                        ReleaseCapture();
                        AttachThreadInput(curTid, childTid, false);
                    } else {
                        ReleaseCapture();
                    }
                    SendMessage(child, WM_CANCELMODE, IntPtr.Zero, IntPtr.Zero);
                } else {
                    ReleaseCapture();
                }
                PostMessage(Handle, WM_NCLBUTTONDOWN, new IntPtr(finalHitTest), MakePointsLParam(pt));
            });
        }

        private Icon CreateBrandIcon() {
            try {
                using (var bmp = new Bitmap(32, 32))
                using (var g = Graphics.FromImage(bmp)) {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.Clear(Color.Transparent);

                    // Antigravity Core Prism: crisp rounded blue tile + floating prism diamond + single upward energy wing
                    using (var bgBrush = new LinearGradientBrush(
                        new Rectangle(2, 2, 28, 28),
                        Color.FromArgb(0, 144, 255),
                        Color.FromArgb(13, 116, 206),
                        45f))
                    using (var borderPen = new Pen(Color.FromArgb(110, 172, 216, 252), 1.0f))
                    using (var path = new GraphicsPath()) {
                        int r = 7;
                        path.AddArc(2, 2, r * 2, r * 2, 180, 90);
                        path.AddArc(30 - r * 2, 2, r * 2, r * 2, 270, 90);
                        path.AddArc(30 - r * 2, 30 - r * 2, r * 2, r * 2, 0, 90);
                        path.AddArc(2, 30 - r * 2, r * 2, r * 2, 90, 90);
                        path.CloseFigure();
                        g.FillPath(bgBrush, path);
                        g.DrawPath(borderPen, path);
                    }

                    // Upper floating diamond core
                    PointF[] diamond = new[] {
                        new PointF(16f, 6.2f),
                        new PointF(22.6f, 12.6f),
                        new PointF(16f, 18.6f),
                        new PointF(9.4f, 12.6f)
                    };
                    using (var coreBrush = new SolidBrush(Color.White)) {
                        g.FillPolygon(coreBrush, diamond);
                    }

                    // Subtle lower prism facet for depth
                    PointF[] lowerFacet = new[] {
                        new PointF(9.4f, 12.6f),
                        new PointF(16f, 18.6f),
                        new PointF(22.6f, 12.6f),
                        new PointF(16f, 14.2f)
                    };
                    using (var facetBrush = new SolidBrush(Color.FromArgb(56, 13, 116, 206))) {
                        g.FillPolygon(facetBrush, lowerFacet);
                    }

                    // Single clean upward-cradling energy chevron wing
                    using (var wingPen = new Pen(Color.FromArgb(235, 244, 255), 2.7f)) {
                        wingPen.StartCap = LineCap.Round;
                        wingPen.EndCap = LineCap.Round;
                        wingPen.LineJoin = LineJoin.Round;
                        g.DrawLines(wingPen, new[] {
                            new PointF(7.2f, 18.4f),
                            new PointF(16f, 25.0f),
                            new PointF(24.8f, 18.4f)
                        });
                    }

                    _hIcon = bmp.GetHicon();
                    return Icon.FromHandle(_hIcon);
                }
            } catch {
                return null;
            }
        }

        protected override CreateParams CreateParams {
            get {
                var cp = base.CreateParams;
                // Keep WS_THICKFRAME & WS_MAXIMIZEBOX; explicitly strip WS_MINIMIZEBOX so Windows never minimizes into bottom-left ghost titlebar
                cp.Style |= WS_THICKFRAME | WS_MAXIMIZEBOX;
                cp.Style &= ~WS_MINIMIZEBOX;
                cp.ExStyle |= WS_EX_TOOLWINDOW;
                cp.ExStyle &= ~WS_EX_APPWINDOW;
                return cp;
            }
        }

        protected override void WndProc(ref Message m) {
            if (m.Msg == WM_SYSCOMMAND) {
                int cmd = (int)(m.WParam.ToInt64() & 0xFFF0);
                if (cmd == SC_MINIMIZE) {
                    EnterOrbMode();
                    m.Result = IntPtr.Zero;
                    return;
                }
            }

            if (m.Msg == WM_NCCALCSIZE && m.WParam != IntPtr.Zero) {
                if (WindowState == FormWindowState.Maximized) {
                    var p = (NCCALCSIZE_PARAMS)Marshal.PtrToStructure(m.LParam, typeof(NCCALCSIZE_PARAMS));
                    int pad = GetSystemMetrics(SM_CXPADDEDBORDER);
                    int fx = GetSystemMetrics(SM_CXSIZEFRAME) + pad;
                    int fy = GetSystemMetrics(SM_CYSIZEFRAME) + pad;
                    p.rgrc0.Left += fx;
                    p.rgrc0.Top += fy;
                    p.rgrc0.Right -= fx;
                    p.rgrc0.Bottom -= fy;
                    Marshal.StructureToPtr(p, m.LParam, false);
                }
                m.Result = IntPtr.Zero;
                return;
            }

            if (m.Msg == WM_GETMINMAXINFO) {
                base.WndProc(ref m);
                try {
                    var mmi = (MINMAXINFO)Marshal.PtrToStructure(m.LParam, typeof(MINMAXINFO));
                    Rectangle wa = GetCurrentWorkingArea();
                    if (_isAnimatingRect) {
                        int minW = Math.Min(OrbPx(), MinSharedWidthPx());
                        mmi.ptMinTrackSize.X = minW;
                        mmi.ptMinTrackSize.Y = Math.Min(OrbPx(), MiniBarHeightPx());
                        mmi.ptMaxTrackSize.X = Math.Max(minW, wa.Width);
                        mmi.ptMaxTrackSize.Y = Math.Max(MinConsoleHeightPx(), wa.Height);
                    } else if (_windowMode == WindowMode.Orb) {
                        int orbPx = OrbPx();
                        mmi.ptMinTrackSize.X = orbPx;
                        mmi.ptMinTrackSize.Y = orbPx;
                        mmi.ptMaxTrackSize.X = orbPx;
                        mmi.ptMaxTrackSize.Y = orbPx;
                    } else if (_windowMode == WindowMode.MiniBar) {
                        int minW = MinSharedWidthPx();
                        int maxW = Math.Max(minW, wa.Width);
                        int barH = MiniBarHeightPx();
                        mmi.ptMinTrackSize.X = minW;
                        mmi.ptMinTrackSize.Y = barH;
                        mmi.ptMaxTrackSize.X = maxW;
                        mmi.ptMaxTrackSize.Y = barH;
                    } else {
                        int minW = MinSharedWidthPx();
                        int minH = MinConsoleHeightPx();
                        mmi.ptMinTrackSize.X = minW;
                        mmi.ptMinTrackSize.Y = minH;
                        mmi.ptMaxTrackSize.X = Math.Max(minW, wa.Width);
                        mmi.ptMaxTrackSize.Y = Math.Max(minH, wa.Height);
                    }
                    Marshal.StructureToPtr(mmi, m.LParam, true);
                    m.Result = IntPtr.Zero;
                    return;
                } catch {}
            }

            if (m.Msg == WM_DPICHANGED) {
                try {
                    long wp = m.WParam.ToInt64();
                    int newDpi = (int)((wp >> 16) & 0xFFFF);
                    if (newDpi < 72) newDpi = (int)(wp & 0xFFFF);
                    if (newDpi >= 72) {
                        float oldScale = _dpiScale > 0.1f ? _dpiScale : 1.0f;
                        float newScale = newDpi / 96.0f;
                        float ratio = newScale / oldScale;
                        _dpiScale = newScale;

                        _sharedWidth = Math.Max(MinSharedWidthPx(), (int)Math.Round(_sharedWidth * ratio));
                        _expandedHeight = Math.Max(MinConsoleHeightPx(), (int)Math.Round(_expandedHeight * ratio));

                        var suggested = (RECT)Marshal.PtrToStructure(m.LParam, typeof(RECT));
                        int targetW;
                        int targetH;
                        if (_windowMode == WindowMode.Orb) {
                            int orbPx = OrbPx();
                            targetW = orbPx;
                            targetH = orbPx;
                        } else if (_windowMode == WindowMode.MiniBar) {
                            targetW = Math.Max(MinSharedWidthPx(), suggested.Right - suggested.Left);
                            targetH = MiniBarHeightPx();
                            _sharedWidth = targetW;
                        } else {
                            targetW = Math.Max(MinSharedWidthPx(), suggested.Right - suggested.Left);
                            targetH = Math.Max(MinConsoleHeightPx(), suggested.Bottom - suggested.Top);
                            _sharedWidth = targetW;
                            _expandedHeight = targetH;
                        }

                        _inModeTransition = true;
                        SetWindowPos(Handle, IntPtr.Zero, suggested.Left, suggested.Top, targetW, targetH, SWP_NOZORDER | SWP_NOACTIVATE);
                        if (_windowMode == WindowMode.Orb) {
                            ApplyOrbRegion(targetW, targetH);
                        }
                        _inModeTransition = false;
                        SyncBounds();
                        if (_windowMode == WindowMode.MiniBar) {
                            _sharedLogicalWidth = ClampLogicalWidth(Width);
                            _savedMiniBarLocation = Location;
                            _hasSavedMiniBarLocation = true;
                        } else if (_windowMode == WindowMode.Console && WindowState == FormWindowState.Normal) {
                            _sharedLogicalWidth = ClampLogicalWidth(Width);
                            _expandedLogicalHeight = ClampLogicalHeight(Height);
                            _savedConsoleLocation = Location;
                            _hasSavedConsoleLocation = true;
                        }
                        PostJsonToWebView(string.Format(
                            CultureInfo.InvariantCulture,
                            "{{\"type\":\"host:dpi\",\"dpiScale\":{0:0.###}}}",
                            _dpiScale
                        ));
                        EmitHostState();
                        EmitPersistentState(false);
                    }
                    m.Result = IntPtr.Zero;
                    return;
                } catch {
                    _inModeTransition = false;
                }
            }

            if (m.Msg == WM_ENTERSIZEMOVE) {
                _inSizeMove = true;
                PostJsonToWebView("{\"type\":\"host:sizemove\",\"active\":true}");
                base.WndProc(ref m);
                return;
            }

            if (m.Msg == WM_EXITSIZEMOVE) {
                _inSizeMove = false;
                if (_windowMode == WindowMode.Orb) {
                    _orbLocation = Location;
                    _hasOrbLocation = true;
                } else if (_windowMode == WindowMode.MiniBar) {
                    if (Width >= MinSharedWidthPx()) {
                        _sharedWidth = Width;
                        _sharedLogicalWidth = ClampLogicalWidth(Width);
                    }
                    _savedMiniBarLocation = Location;
                    _hasSavedMiniBarLocation = true;
                } else if (WindowState == FormWindowState.Normal) {
                    if (Width >= MinSharedWidthPx()) {
                        _sharedWidth = Width;
                        _sharedLogicalWidth = ClampLogicalWidth(Width);
                    }
                    if (Height >= MinConsoleHeightPx()) {
                        _expandedHeight = Height;
                        _expandedLogicalHeight = ClampLogicalHeight(Height);
                    }
                    _savedConsoleLocation = Location;
                    _hasSavedConsoleLocation = true;
                }
                SyncBounds();
                EmitSizeMoveEnd();
                EmitPersistentState(false);
                base.WndProc(ref m);
                return;
            }

            base.WndProc(ref m);
        }

        private void ApplyDwmChrome() {
            try {
                int corner = _windowMode == WindowMode.Orb ? DWMWCP_DONOTROUND : DWMWCP_ROUND;
                DwmSetWindowAttribute(Handle, DWMWA_WINDOW_CORNER_PREFERENCE, ref corner, sizeof(int));
                int dark = _isDark ? 1 : 0;
                DwmSetWindowAttribute(Handle, DWMWA_USE_IMMERSIVE_DARK_MODE, ref dark, sizeof(int));
                var margins = new MARGINS { cxLeftWidth = 0, cxRightWidth = 0, cyTopHeight = 0, cyBottomHeight = 1 };
                DwmExtendFrameIntoClientArea(Handle, ref margins);
            } catch {}
        }

        private void ApplyWebViewBackgroundColor() {
            if (_controller == null) return;
            try {
                ICoreWebView2Controller2 ctrl2 = _controller as ICoreWebView2Controller2;
                if (ctrl2 != null) {
                    ctrl2.put_DefaultBackgroundColor(GetWebViewThemeColor(_isDark));
                }
            } catch {}
        }

        private void ApplyOrbRegion(int w, int h) {
            if (!IsHandleCreated) return;
            IntPtr rgn = CreateEllipticRgn(0, 0, w + 1, h + 1);
            if (rgn != IntPtr.Zero) {
                int res = SetWindowRgn(Handle, rgn, true);
                if (res == 0) {
                    DeleteObject(rgn);
                }
            }
        }

        private void ClearWindowRegion() {
            if (!IsHandleCreated) return;
            try { SetWindowRgn(Handle, IntPtr.Zero, true); } catch {}
        }

        private void SyncWebViewBoundsExplicit(int width, int height) {
            if (_controller == null) return;
            int w = Math.Max(1, width);
            int h = Math.Max(1, height);
            try {
                var rect = new RECT {
                    Left = 0,
                    Top = 0,
                    Right = w,
                    Bottom = h
                };
                _controller.put_Bounds(rect);
                _lastSyncedRect = rect;
                _hasSyncedRect = true;
            } catch {}
        }

        private void SyncBounds() {
            if (_controller == null) return;
            int w = Math.Max(1, ClientSize.Width);
            int h = Math.Max(1, ClientSize.Height);
            if (_hasSyncedRect && _lastSyncedRect.Right == w && _lastSyncedRect.Bottom == h) {
                return;
            }
            try {
                var rect = new RECT {
                    Left = 0,
                    Top = 0,
                    Right = w,
                    Bottom = h
                };
                _controller.put_Bounds(rect);
                _lastSyncedRect = rect;
                _hasSyncedRect = true;
            } catch {}
        }

        private string ModeName() {
            if (_windowMode == WindowMode.Orb) return "orb";
            if (_windowMode == WindowMode.MiniBar) return "minibar";
            return "console";
        }

        private void PostJsonToWebView(string json) {
            if (_webview == null || IsDisposed) return;
            try {
                _webview.PostWebMessageAsJson(json);
            } catch {}
        }

        private int ClampLogicalWidth(int widthPx) {
            float s = _dpiScale > 0.1f ? _dpiScale : 1.0f;
            int logical = (int)Math.Round(widthPx / s);
            return Math.Max(MIN_SHARED_LOGICAL_WIDTH, Math.Min(MAX_SHARED_LOGICAL_WIDTH, logical));
        }

        private int ClampLogicalHeight(int heightPx) {
            float s = _dpiScale > 0.1f ? _dpiScale : 1.0f;
            int logical = (int)Math.Round(heightPx / s);
            return Math.Max(MIN_CONSOLE_LOGICAL_HEIGHT, Math.Min(1200, logical));
        }

        private void EmitPersistentState(bool closing) {
            try {
                string xJson = _hasSavedConsoleLocation ? _savedConsoleLocation.X.ToString(CultureInfo.InvariantCulture) : "null";
                string yJson = _hasSavedConsoleLocation ? _savedConsoleLocation.Y.ToString(CultureInfo.InvariantCulture) : "null";
                string miniXJson = _hasSavedMiniBarLocation ? _savedMiniBarLocation.X.ToString(CultureInfo.InvariantCulture) : "null";
                string miniYJson = _hasSavedMiniBarLocation ? _savedMiniBarLocation.Y.ToString(CultureInfo.InvariantCulture) : "null";
                string orbXJson = _hasOrbLocation ? _orbLocation.X.ToString(CultureInfo.InvariantCulture) : "null";
                string orbYJson = _hasOrbLocation ? _orbLocation.Y.ToString(CultureInfo.InvariantCulture) : "null";
                string json = string.Format(
                    CultureInfo.InvariantCulture,
                    "{{\"mode\":\"{0}\",\"pinned\":{1},\"maximized\":{2},\"logicalWidth\":{3},\"logicalHeight\":{4},\"x\":{5},\"y\":{6},\"miniBarX\":{7},\"miniBarY\":{8},\"orbX\":{9},\"orbY\":{10},\"closing\":{11}}}",
                    ModeName(),
                    TopMost ? "true" : "false",
                    (_windowMode == WindowMode.Console && WindowState == FormWindowState.Maximized) ? "true" : "false",
                    _sharedLogicalWidth,
                    _expandedLogicalHeight,
                    xJson,
                    yJson,
                    miniXJson,
                    miniYJson,
                    orbXJson,
                    orbYJson,
                    closing ? "true" : "false"
                );
                Console.Out.WriteLine("STATE:" + json);
                Console.Out.Flush();
            } catch {}
        }

        private void EmitHostState() {
            int logicalW = _sharedLogicalWidth;
            int logicalH = _windowMode == WindowMode.Console ? _expandedLogicalHeight : Math.Max(1, (int)Math.Round(Height / _dpiScale));
            string json = string.Format(
                CultureInfo.InvariantCulture,
                "{{\"type\":\"host:state\",\"mode\":\"{0}\",\"pinned\":{1},\"maximized\":{2},\"dpiScale\":{3:0.###},\"logicalWidth\":{4},\"logicalHeight\":{5},\"expandedHeight\":{6},\"x\":{7},\"y\":{8}}}",
                ModeName(),
                TopMost ? "true" : "false",
                (_windowMode == WindowMode.Console && WindowState == FormWindowState.Maximized) ? "true" : "false",
                _dpiScale,
                logicalW,
                logicalH,
                _expandedLogicalHeight,
                Left,
                Top
            );
            PostJsonToWebView(json);
        }

        private void EmitSizeMoveEnd() {
            int logicalW = _sharedLogicalWidth;
            int logicalH = _windowMode == WindowMode.Console ? _expandedLogicalHeight : Math.Max(1, (int)Math.Round(Height / _dpiScale));
            string orbXJson = _hasOrbLocation ? _orbLocation.X.ToString(CultureInfo.InvariantCulture) : "null";
            string orbYJson = _hasOrbLocation ? _orbLocation.Y.ToString(CultureInfo.InvariantCulture) : "null";
            string json = string.Format(
                CultureInfo.InvariantCulture,
                "{{\"type\":\"host:sizemove\",\"active\":false,\"mode\":\"{0}\",\"logicalWidth\":{1},\"logicalHeight\":{2},\"x\":{3},\"y\":{4},\"orbX\":{5},\"orbY\":{6}}}",
                ModeName(),
                logicalW,
                logicalH,
                Left,
                Top,
                orbXJson,
                orbYJson
            );
            PostJsonToWebView(json);
        }

        private void EnsureOrbForm() {
            if (_orbForm != null && !_orbForm.IsDisposed) return;
            _orbForm = new OrbOverlayForm(_dpiScale, _isDark, TopMost);
            _orbForm.OnSingleClick = delegate { EnterMiniBarMode(_miniBarLogicalHeight); };
            _orbForm.OnDoubleClick = delegate { EnterConsoleMode(); };
            _orbForm.OnContextMenuRequested = delegate { ShowOrbContextMenu(); };
            _orbForm.OnCloseRequested = delegate { RequestGracefulClose(); };
            _orbForm.OnDragFinished = delegate(Point loc) {
                int canvasPx = _orbForm != null ? _orbForm.CanvasPx() : OrbPx();
                Point clamped = ClampToWorkingArea(loc.X, loc.Y, canvasPx, canvasPx);
                if (clamped != loc && _orbForm != null && _orbForm.IsHandleCreated) {
                    SetWindowPos(_orbForm.Handle, IntPtr.Zero, clamped.X, clamped.Y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
                }
                _orbLocation = clamped;
                _hasOrbLocation = true;
                Rectangle wa = GetWorkingAreaForPoint(clamped.X + canvasPx / 2, clamped.Y + canvasPx / 2);
                _orbAnchorRight = (clamped.X + canvasPx / 2) > (wa.Left + wa.Width / 2);
                EmitSizeMoveEnd();
                EmitPersistentState(false);
            };
        }

        private void RefreshWindowDpiScale() {
            if (!IsHandleCreated) return;
            try {
                uint d = GetDpiForWindow(Handle);
                if (d >= 72) {
                    float next = d / 96.0f;
                    if (Math.Abs(next - _dpiScale) > 0.01f) {
                        _dpiScale = next;
                        if (_orbForm != null && !_orbForm.IsDisposed) {
                            _orbForm.SetDpiScale(_dpiScale);
                        }
                    }
                }
            } catch {}
        }

        private void SetFormLayeredAlpha(byte alpha) {
            if (IsDisposed || !IsHandleCreated) return;
            try {
                if (!_formLayeredActive) {
                    int ex = GetWindowLong(Handle, GWL_EXSTYLE);
                    if ((ex & WS_EX_LAYERED) == 0) {
                        SetWindowLong(Handle, GWL_EXSTYLE, ex | WS_EX_LAYERED);
                    }
                    _formLayeredActive = true;
                }
                SetLayeredWindowAttributes(Handle, 0, alpha, LWA_ALPHA);
            } catch {}
        }

        private void ClearFormLayeredAlpha() {
            if (IsDisposed || !IsHandleCreated || !_formLayeredActive) {
                _formLayeredActive = false;
                return;
            }
            try {
                SetLayeredWindowAttributes(Handle, 0, 255, LWA_ALPHA);
                int ex = GetWindowLong(Handle, GWL_EXSTYLE);
                if ((ex & WS_EX_LAYERED) != 0) {
                    SetWindowLong(Handle, GWL_EXSTYLE, ex & ~WS_EX_LAYERED);
                    SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
                }
            } catch {}
            _formLayeredActive = false;
        }

        private void CancelMorphAnimation() {
            System.Threading.Interlocked.Increment(ref _animGeneration);
            _isAnimatingRect = false;
            if (_morphTimer != null) {
                try { _morphTimer.Stop(); _morphTimer.Dispose(); } catch {}
                _morphTimer = null;
            }
            if (_orbForm != null && !_orbForm.IsDisposed) {
                _orbForm.IsMorphing = false;
            }
            ClearFormLayeredAlpha();
        }

        private static bool AreClientAnimationsEnabled() {
            try {
                bool enabled = true;
                if (SystemParametersInfo(SPI_GETCLIENTAREAANIMATION, 0, out enabled, 0)) {
                    return enabled;
                }
            } catch {}
            return true;
        }

        private static int LerpInt(int a, int b, double t) {
            return (int)Math.Round(a + (b - a) * t);
        }

        private static double CriticallyDampedProgress(double elapsedMs, double durationMs, double omega) {
            if (durationMs <= 0.0 || elapsedMs >= durationMs) return 1.0;
            if (elapsedMs <= 0.0) return 0.0;
            double t = elapsedMs / 1000.0;
            double totalT = durationMs / 1000.0;
            double raw = 1.0 - (1.0 + omega * t) * Math.Exp(-omega * t);
            double norm = 1.0 - (1.0 + omega * totalT) * Math.Exp(-omega * totalT);
            if (norm <= 1e-6) return Math.Max(0.0, Math.Min(1.0, elapsedMs / durationMs));
            return Math.Max(0.0, Math.Min(1.0, raw / norm));
        }

        private void StartVsyncAnimation(double durationMs, double omega, Func<double, double, bool> onFrame, Action onComplete) {
            int gen = System.Threading.Interlocked.Increment(ref _animGeneration);
            if (!AreClientAnimationsEnabled() || durationMs <= 0.0) {
                if (!IsDisposed && IsHandleCreated) {
                    try { onFrame(1.0, 1.0); } catch {}
                    try { if (onComplete != null) onComplete(); } catch {}
                }
                return;
            }
            var pump = new System.Threading.Thread(delegate() {
                bool timerRaised = false;
                var frameGate = new System.Threading.ManualResetEventSlim(false);
                try {
                    try { timerRaised = (timeBeginPeriod(1) == 0); } catch {}
                    var sw = Stopwatch.StartNew();
                    while (System.Threading.Thread.VolatileRead(ref _animGeneration) == gen) {
                        if (IsDisposed || !IsHandleCreated) break;
                        int hr = -1;
                        try { hr = DwmFlush(); } catch {}
                        if (hr != 0) {
                            System.Threading.Thread.Sleep(7);
                        }
                        if (System.Threading.Thread.VolatileRead(ref _animGeneration) != gen) break;
                        if (IsDisposed || !IsHandleCreated) break;

                        double elapsed = sw.Elapsed.TotalMilliseconds;
                        double rawT = Math.Min(1.0, elapsed / durationMs);
                        double springT = CriticallyDampedProgress(elapsed, durationMs, omega);
                        bool keepGoing = false;
                        bool completed = false;
                        frameGate.Reset();
                        try {
                            BeginInvoke((MethodInvoker)delegate {
                                try {
                                    if (System.Threading.Thread.VolatileRead(ref _animGeneration) != gen || IsDisposed || !IsHandleCreated) {
                                        keepGoing = false;
                                        return;
                                    }
                                    keepGoing = onFrame(rawT, springT);
                                    if (rawT >= 1.0 || !keepGoing) {
                                        completed = true;
                                        if (onComplete != null) onComplete();
                                    }
                                } catch {
                                    keepGoing = false;
                                } finally {
                                    try { frameGate.Set(); } catch {}
                                }
                            });
                        } catch {
                            break;
                        }
                        if (!frameGate.Wait(120)) break;
                        if (completed || rawT >= 1.0 || !keepGoing) break;
                    }
                } finally {
                    try { frameGate.Dispose(); } catch {}
                    if (timerRaised) {
                        try { timeEndPeriod(1); } catch {}
                    }
                }
            });
            pump.IsBackground = true;
            pump.Start();
        }

        private void StartMiniBarToConsoleAnim(Rectangle fromBar, Rectangle toConsole, bool upward) {
            CancelMorphAnimation();
            _isAnimatingRect = true;
            const double durationMs = 255.0;
            const double omega = 26.0;

            EmitHostState();
            PostJsonToWebView(string.Format(
                CultureInfo.InvariantCulture,
                "{{\"type\":\"host:anim\",\"phase\":\"expand_start\",\"direction\":\"{0}\",\"durationMs\":{1}}}",
                upward ? "up" : "down",
                (int)durationMs
            ));
            // Zero-reflow pre-render: lock WebView2 bounds to final console dimensions once before animation starts
            SyncWebViewBoundsExplicit(toConsole.Width, toConsole.Height);

            StartVsyncAnimation(
                durationMs,
                omega,
                delegate(double rawT, double s) {
                    if (_windowMode != WindowMode.Console) return false;
                    int curX = LerpInt(fromBar.X, toConsole.X, s);
                    int curY = LerpInt(fromBar.Y, toConsole.Y, s);
                    int curW = LerpInt(fromBar.Width, toConsole.Width, s);
                    int curH = LerpInt(fromBar.Height, toConsole.Height, s);
                    SetWindowPos(Handle, IntPtr.Zero, curX, curY, curW, curH, SWP_NOZORDER | SWP_NOACTIVATE);
                    return true;
                },
                delegate() {
                    _isAnimatingRect = false;
                    if (_windowMode != WindowMode.Console || IsDisposed || !IsHandleCreated) return;
                    SetWindowPos(Handle, IntPtr.Zero, toConsole.X, toConsole.Y, toConsole.Width, toConsole.Height, SWP_NOZORDER | SWP_NOACTIVATE);
                    _savedConsoleLocation = new Point(toConsole.X, toConsole.Y);
                    _hasSavedConsoleLocation = true;
                    _hasSyncedRect = false;
                    SyncBounds();
                    PostJsonToWebView("{\"type\":\"host:anim\",\"phase\":\"end\",\"mode\":\"console\"}");
                    EmitHostState();
                    EmitPersistentState(false);
                }
            );
        }

        private void StartConsoleToMiniBarAnim(Rectangle fromConsole, Rectangle toBar) {
            CancelMorphAnimation();
            _isAnimatingRect = true;
            const double durationMs = 210.0;
            const double omega = 28.0;

            PostJsonToWebView(string.Format(
                CultureInfo.InvariantCulture,
                "{{\"type\":\"host:anim\",\"phase\":\"collapse_start\",\"durationMs\":{0}}}",
                (int)durationMs
            ));

            StartVsyncAnimation(
                durationMs,
                omega,
                delegate(double rawT, double s) {
                    if (_windowMode != WindowMode.MiniBar) return false;
                    int curX = LerpInt(fromConsole.X, toBar.X, s);
                    int curY = LerpInt(fromConsole.Y, toBar.Y, s);
                    int curW = LerpInt(fromConsole.Width, toBar.Width, s);
                    int curH = LerpInt(fromConsole.Height, toBar.Height, s);
                    SetWindowPos(Handle, IntPtr.Zero, curX, curY, curW, curH, SWP_NOZORDER | SWP_NOACTIVATE);
                    return true;
                },
                delegate() {
                    _isAnimatingRect = false;
                    if (_windowMode != WindowMode.MiniBar || IsDisposed || !IsHandleCreated) return;
                    SetWindowPos(Handle, IntPtr.Zero, toBar.X, toBar.Y, toBar.Width, toBar.Height, SWP_NOZORDER | SWP_NOACTIVATE);
                    _savedMiniBarLocation = new Point(toBar.X, toBar.Y);
                    _hasSavedMiniBarLocation = true;
                    _hasSyncedRect = false;
                    SyncBounds();
                    PostJsonToWebView("{\"type\":\"host:anim\",\"phase\":\"end\",\"mode\":\"minibar\"}");
                    EmitHostState();
                    EmitPersistentState(false);
                }
            );
        }

        private void StartOrbToMiniBarMorph(Rectangle fromDisc, Rectangle toBar) {
            CancelMorphAnimation();
            EnsureOrbForm();
            _orbForm.SetDpiScale(_dpiScale);
            _orbForm.SetTheme(_isDark);
            _orbForm.UpdateTelemetry(_orbRatio, _orbHealth, _orbActiveTurn, _orbTipText);
            _orbForm.IsMorphing = true;

            // Pre-position & render real WebView2 MiniBar invisibly at alpha=0 so chips lay out cleanly before crossfade
            SetFormLayeredAlpha(0);
            IntPtr zAfter = TopMost ? new IntPtr(-1) : new IntPtr(-2);
            SetWindowPos(Handle, zAfter, toBar.X, toBar.Y, toBar.Width, toBar.Height, SWP_NOACTIVATE | SWP_SHOWWINDOW);
            ShowWindow(Handle, 4); // SW_SHOWNOACTIVATE
            SyncBounds();
            EmitHostState();

            const double durationMs = 225.0;
            StartVsyncAnimation(
                durationMs,
                26.0,
                delegate(double rawT, double e) {
                    if (_orbForm == null || _orbForm.IsDisposed || _windowMode != WindowMode.MiniBar) return false;
                    int curX = LerpInt(fromDisc.X, toBar.X, e);
                    int curY = LerpInt(fromDisc.Y, toBar.Y, e);
                    int curW = LerpInt(fromDisc.Width, toBar.Width, e);
                    int curH = LerpInt(fromDisc.Height, toBar.Height, e);
                    float curR = (float)(24.0 + (8.0 - 24.0) * e);

                    byte formAlpha = 0;
                    byte orbAlpha = 255;
                    if (rawT >= 0.56) {
                        double ft = Math.Min(1.0, (rawT - 0.56) / 0.44);
                        double smooth = ft * ft * (3.0 - 2.0 * ft);
                        formAlpha = (byte)Math.Round(255.0 * smooth);
                        orbAlpha = (byte)Math.Round(255.0 * (1.0 - smooth * 0.85));
                    }

                    _orbForm.PaintMorphFrame(curX, curY, curW, curH, curR, (float)e, orbAlpha, TopMost);
                    if (formAlpha > 0) {
                        SetWindowPos(Handle, TopMost ? new IntPtr(-1) : new IntPtr(-2), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
                    }
                    SetFormLayeredAlpha(formAlpha);
                    return true;
                },
                delegate() {
                    ClearFormLayeredAlpha();
                    if (_orbForm != null && !_orbForm.IsDisposed) {
                        _orbForm.IsMorphing = false;
                        _orbForm.HideOrb();
                    }
                    if (_windowMode != WindowMode.MiniBar || IsDisposed || !IsHandleCreated) return;
                    ShowWindow(Handle, 5); // SW_SHOW
                    SetWindowPos(Handle, TopMost ? new IntPtr(-1) : new IntPtr(-2), toBar.X, toBar.Y, toBar.Width, toBar.Height, SWP_NOACTIVATE);
                    SyncBounds();
                    EmitHostState();
                    EmitPersistentState(false);
                }
            );
        }

        private void StartMiniBarToOrbMorph(Rectangle fromBar, Rectangle toDisc, Point finalOrbLoc) {
            CancelMorphAnimation();
            EnsureOrbForm();
            _orbForm.SetDpiScale(_dpiScale);
            _orbForm.SetTheme(_isDark);
            _orbForm.UpdateTelemetry(_orbRatio, _orbHealth, _orbActiveTurn, _orbTipText);
            _orbForm.IsMorphing = true;

            // Paint morph shell immediately underneath MiniBar at t=0, then fade MiniBar out in first 55ms
            _orbForm.PaintMorphFrame(fromBar.X, fromBar.Y, fromBar.Width, fromBar.Height, 8f, 1f, 255, TopMost);
            SetFormLayeredAlpha(255);
            SetWindowPos(Handle, TopMost ? new IntPtr(-1) : new IntPtr(-2), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);

            const double durationMs = 220.0;
            bool formHidden = false;
            StartVsyncAnimation(
                durationMs,
                27.0,
                delegate(double rawT, double e) {
                    if (_orbForm == null || _orbForm.IsDisposed || _windowMode != WindowMode.Orb) return false;
                    if (!formHidden) {
                        if (rawT < 0.26) {
                            double ft = 1.0 - (rawT / 0.26);
                            SetFormLayeredAlpha((byte)Math.Round(255.0 * ft));
                        } else {
                            formHidden = true;
                            ShowWindow(Handle, 0); // SW_HIDE
                            ClearFormLayeredAlpha();
                        }
                    }

                    int curX = LerpInt(fromBar.X, toDisc.X, e);
                    int curY = LerpInt(fromBar.Y, toDisc.Y, e);
                    int curW = LerpInt(fromBar.Width, toDisc.Width, e);
                    int curH = LerpInt(fromBar.Height, toDisc.Height, e);
                    float curR = (float)(8.0 + (24.0 - 8.0) * e);
                    _orbForm.PaintMorphFrame(curX, curY, curW, curH, curR, (float)(1.0 - e), 255, TopMost);
                    return true;
                },
                delegate() {
                    ClearFormLayeredAlpha();
                    if (IsHandleCreated) ShowWindow(Handle, 0);
                    if (_orbForm != null && !_orbForm.IsDisposed) {
                        _orbForm.IsMorphing = false;
                        _orbForm.ShowAt(finalOrbLoc, TopMost);
                    }
                    EmitHostState();
                    EmitPersistentState(false);
                }
            );
        }

        private void StartOrbToConsoleFade(Rectangle toConsole) {
            CancelMorphAnimation();
            EnsureOrbForm();
            _orbForm.IsMorphing = true;

            SetFormLayeredAlpha(0);
            IntPtr zAfter = TopMost ? new IntPtr(-1) : new IntPtr(-2);
            SetWindowPos(Handle, zAfter, toConsole.X, toConsole.Y, toConsole.Width, toConsole.Height, SWP_NOACTIVATE | SWP_SHOWWINDOW);
            ShowWindow(Handle, 4);
            SyncBounds();
            EmitHostState();

            const double durationMs = 185.0;
            int padPx = _orbForm.ShadowPadPx();
            int discX = _orbForm.Left + padPx;
            int discY = _orbForm.Top + padPx;
            int orbPx = OrbPx();

            StartVsyncAnimation(
                durationMs,
                26.0,
                delegate(double rawT, double e) {
                    if (_windowMode != WindowMode.Console) return false;
                    byte formAlpha = (byte)Math.Round(255.0 * e);
                    byte orbAlpha = (byte)Math.Round(255.0 * (1.0 - e));
                    if (_orbForm != null && !_orbForm.IsDisposed && orbAlpha > 2) {
                        _orbForm.PaintMorphFrame(discX, discY, orbPx, orbPx, 24f, 0f, orbAlpha, TopMost);
                    }
                    SetFormLayeredAlpha(formAlpha);
                    return true;
                },
                delegate() {
                    ClearFormLayeredAlpha();
                    if (_orbForm != null && !_orbForm.IsDisposed) {
                        _orbForm.IsMorphing = false;
                        _orbForm.HideOrb();
                    }
                    if (_windowMode != WindowMode.Console || IsDisposed || !IsHandleCreated) return;
                    ShowWindow(Handle, 5);
                    SyncBounds();
                    EmitHostState();
                    EmitPersistentState(false);
                }
            );
        }

        private void EnterOrbMode() {
            CancelMorphAnimation();
            if (_orbForm != null && !_orbForm.IsDisposed) _orbForm.CancelPendingClick();
            if (_windowMode == WindowMode.Orb) {
                EnsureOrbForm();
                if (_orbForm != null && !_orbForm.Visible) {
                    int canvasPx = _orbForm.CanvasPx();
                    Point clamped = ClampToWorkingArea(_orbLocation.X, _orbLocation.Y, canvasPx, canvasPx);
                    _orbLocation = clamped;
                    _hasOrbLocation = true;
                    _orbForm.SetTheme(_isDark);
                    _orbForm.UpdateTelemetry(_orbRatio, _orbHealth, _orbActiveTurn, _orbTipText);
                    _orbForm.ShowAt(clamped, TopMost);
                }
                if (IsHandleCreated) ShowWindow(Handle, 0);
                EmitHostState();
                return;
            }
            WindowMode prevMode = _windowMode;
            Rectangle prevRect = new Rectangle(Left, Top, Width, Height);
            bool bootingDirectOrb = (_initialMode == WindowMode.Orb && !_readyEmitted && _webview == null);
            Point finalOrbLoc;
            int padPx;
            int orbPx = OrbPx();
            _inModeTransition = true;
            try {
                if (!bootingDirectOrb) {
                    if (_windowMode == WindowMode.Console && WindowState == FormWindowState.Normal) {
                        if (Width >= MinSharedWidthPx()) {
                            _sharedWidth = Width;
                            _sharedLogicalWidth = ClampLogicalWidth(Width);
                        }
                        if (Height >= MinConsoleHeightPx()) {
                            _expandedHeight = Height;
                            _expandedLogicalHeight = ClampLogicalHeight(Height);
                        }
                        _savedConsoleLocation = Location;
                        _hasSavedConsoleLocation = true;
                    } else if (_windowMode == WindowMode.MiniBar) {
                        if (Width >= MinSharedWidthPx()) {
                            _sharedWidth = Width;
                            _sharedLogicalWidth = ClampLogicalWidth(Width);
                        }
                        _savedMiniBarLocation = Location;
                        _hasSavedMiniBarLocation = true;
                    }
                }

                if (WindowState == FormWindowState.Maximized) {
                    WindowState = FormWindowState.Normal;
                }

                EnsureOrbForm();
                int canvasPx = _orbForm.CanvasPx();
                padPx = _orbForm.ShadowPadPx();
                orbPx = OrbPx();
                int targetX;
                int targetY;
                if (_hasOrbLocation) {
                    targetX = _orbLocation.X;
                    targetY = _orbLocation.Y;
                } else {
                    Rectangle wa = GetCurrentWorkingArea();
                    _orbAnchorRight = (Left + Width / 2) > (wa.Left + wa.Width / 2);
                    int discX = _orbAnchorRight ? (Right - orbPx) : Left;
                    int discY = Top + (Height - orbPx) / 2;
                    targetX = discX - padPx;
                    targetY = discY - padPx;
                }

                _windowMode = WindowMode.Orb;
                finalOrbLoc = ClampToWorkingArea(targetX, targetY, canvasPx, canvasPx);
                _orbLocation = finalOrbLoc;
                _hasOrbLocation = true;
                Rectangle orbWa = GetWorkingAreaForPoint(finalOrbLoc.X + canvasPx / 2, finalOrbLoc.Y + canvasPx / 2);
                _orbAnchorRight = (finalOrbLoc.X + canvasPx / 2) > (orbWa.Left + orbWa.Width / 2);
            } finally {
                _inModeTransition = false;
            }

            if (prevMode == WindowMode.MiniBar && _webview != null && IsHandleCreated && prevRect.Width > 0 && prevRect.Height > 0) {
                Rectangle toDisc = new Rectangle(finalOrbLoc.X + padPx, finalOrbLoc.Y + padPx, orbPx, orbPx);
                StartMiniBarToOrbMorph(prevRect, toDisc, finalOrbLoc);
                return;
            }

            _orbForm.SetDpiScale(_dpiScale);
            _orbForm.SetTheme(_isDark);
            _orbForm.UpdateTelemetry(_orbRatio, _orbHealth, _orbActiveTurn, _orbTipText);
            _orbForm.ShowAt(finalOrbLoc, TopMost);
            if (IsHandleCreated && _webview != null) {
                ShowWindow(Handle, 0);
            }
            EmitHostState();
            if (!bootingDirectOrb) {
                EmitPersistentState(false);
            }
        }

        private void EnterMiniBarMode(int logicalHeight) {
            CancelMorphAnimation();
            if (_orbForm != null && !_orbForm.IsDisposed) _orbForm.CancelPendingClick();
            if (logicalHeight > 0) {
                _miniBarLogicalHeight = Math.Max(36, Math.Min(120, logicalHeight));
            }
            bool leavingOrb = (_windowMode == WindowMode.Orb);
            bool leavingConsole = (_windowMode == WindowMode.Console);
            bool animateFromOrb = leavingOrb && _orbForm != null && !_orbForm.IsDisposed && _orbForm.Visible && _webview != null && IsHandleCreated;
            Rectangle fromDisc = Rectangle.Empty;
            if (animateFromOrb) {
                int padPx = _orbForm.ShadowPadPx();
                fromDisc = new Rectangle(_orbForm.Left + padPx, _orbForm.Top + padPx, OrbPx(), OrbPx());
            }

            Rectangle fromConsole = Rectangle.Empty;
            bool animateFromConsole = false;
            Point clamped;
            int targetW;
            int targetH;
            _inModeTransition = true;
            try {
                if (leavingOrb) {
                    if (_orbForm != null && !_orbForm.IsDisposed) {
                        _orbLocation = _orbForm.Location;
                        _hasOrbLocation = true;
                        if (!animateFromOrb) _orbForm.HideOrb();
                    }
                } else if (leavingConsole && WindowState == FormWindowState.Normal) {
                    if (Width >= MinSharedWidthPx()) {
                        _sharedWidth = Width;
                        _sharedLogicalWidth = ClampLogicalWidth(Width);
                    }
                    if (Height >= MinConsoleHeightPx()) {
                        _expandedHeight = Height;
                        _expandedLogicalHeight = ClampLogicalHeight(Height);
                    }
                    _savedConsoleLocation = Location;
                    _hasSavedConsoleLocation = true;
                }

                if (WindowState == FormWindowState.Maximized) {
                    WindowState = FormWindowState.Normal;
                }
                if (leavingConsole) {
                    fromConsole = new Rectangle(Left, Top, Width, Height);
                }

                _windowMode = WindowMode.MiniBar;
                if (leavingOrb) {
                    ClearWindowRegion();
                    int corner = DWMWCP_ROUND;
                    try { DwmSetWindowAttribute(Handle, DWMWA_WINDOW_CORNER_PREFERENCE, ref corner, sizeof(int)); } catch {}
                }

                Rectangle wa = GetCurrentWorkingArea();
                int minW = MinSharedWidthPx();
                int maxW = Math.Max(minW, wa.Width);
                targetW = Math.Max(minW, Math.Min(maxW, _sharedWidth));
                _sharedWidth = targetW;
                targetH = MiniBarHeightPx();

                int baseX;
                int baseY;
                if (leavingOrb) {
                    if (_hasSavedMiniBarLocation) {
                        baseX = _savedMiniBarLocation.X;
                        baseY = _savedMiniBarLocation.Y;
                    } else {
                        int padPx = (_orbForm != null && !_orbForm.IsDisposed)
                            ? _orbForm.ShadowPadPx()
                            : Math.Max(4, (int)Math.Round(OrbOverlayForm.ORB_SHADOW_PAD_LOGICAL * _dpiScale));
                        int orbPx = OrbPx();
                        int discX = _orbLocation.X + padPx;
                        int discY = _orbLocation.Y + padPx;
                        baseX = _orbAnchorRight ? (discX + orbPx - targetW) : discX;
                        baseY = discY + (orbPx - targetH) / 2;
                    }
                } else if (leavingConsole) {
                    // Collapse strictly in-place back to the current Console edge (bottom if expanded upward & untouched, otherwise top)
                    baseX = fromConsole.Left;
                    bool keepBottomAnchor = _consoleExpandedUpward && Math.Abs(fromConsole.Bottom - _consoleExpandAnchorBottom) <= 48;
                    baseY = keepBottomAnchor ? (fromConsole.Bottom - targetH) : fromConsole.Top;
                } else {
                    baseX = Left;
                    baseY = Top;
                }

                clamped = ClampToWorkingArea(baseX, baseY, targetW, targetH);
                _savedMiniBarLocation = clamped;
                _hasSavedMiniBarLocation = true;
                animateFromConsole = leavingConsole && _webview != null && IsHandleCreated && fromConsole.Height > targetH + 4 && AreClientAnimationsEnabled();
                if (!animateFromOrb && !animateFromConsole) {
                    uint flags = leavingOrb ? SWP_SHOWWINDOW : (SWP_NOZORDER | SWP_NOACTIVATE);
                    IntPtr zAfter = leavingOrb ? (TopMost ? new IntPtr(-1) : new IntPtr(-2)) : IntPtr.Zero;
                    SetWindowPos(Handle, zAfter, clamped.X, clamped.Y, targetW, targetH, flags);
                    if (leavingOrb) {
                        ShowWindow(Handle, 5); // SW_SHOW
                    }
                }
            } finally {
                _inModeTransition = false;
            }

            if (animateFromOrb) {
                StartOrbToMiniBarMorph(fromDisc, new Rectangle(clamped.X, clamped.Y, targetW, targetH));
                return;
            }
            if (animateFromConsole) {
                StartConsoleToMiniBarAnim(fromConsole, new Rectangle(clamped.X, clamped.Y, targetW, targetH));
                return;
            }
            SyncBounds();
            EmitHostState();
            EmitPersistentState(false);
        }

        private void EnterConsoleMode() {
            CancelMorphAnimation();
            if (_orbForm != null && !_orbForm.IsDisposed) _orbForm.CancelPendingClick();
            bool leavingOrb = (_windowMode == WindowMode.Orb);
            bool leavingMiniBar = (_windowMode == WindowMode.MiniBar);
            bool animateFromOrb = leavingOrb && _orbForm != null && !_orbForm.IsDisposed && _orbForm.Visible && _webview != null && IsHandleCreated;
            Rectangle fromBar = leavingMiniBar ? new Rectangle(Left, Top, Width, Height) : Rectangle.Empty;
            bool animateFromMiniBar = false;
            Point clamped;
            int targetW;
            int targetH;
            _inModeTransition = true;
            try {
                if (leavingOrb) {
                    if (_orbForm != null && !_orbForm.IsDisposed) {
                        _orbLocation = _orbForm.Location;
                        _hasOrbLocation = true;
                        if (!animateFromOrb) _orbForm.HideOrb();
                    }
                } else if (leavingMiniBar) {
                    if (Width >= MinSharedWidthPx()) {
                        _sharedWidth = Width;
                        _sharedLogicalWidth = ClampLogicalWidth(Width);
                    }
                    _savedMiniBarLocation = Location;
                    _hasSavedMiniBarLocation = true;
                }

                _windowMode = WindowMode.Console;
                if (leavingOrb) {
                    ClearWindowRegion();
                    int corner = DWMWCP_ROUND;
                    try { DwmSetWindowAttribute(Handle, DWMWA_WINDOW_CORNER_PREFERENCE, ref corner, sizeof(int)); } catch {}
                }

                Rectangle wa = GetCurrentWorkingArea();
                int minW = MinSharedWidthPx();
                int minH = MinConsoleHeightPx();
                int maxW = Math.Max(minW, wa.Width);
                int maxH = Math.Max(minH, wa.Height);
                targetW = Math.Max(minW, Math.Min(maxW, _sharedWidth));
                targetH = Math.Max(minH, Math.Min(maxH, _expandedHeight));
                _sharedWidth = targetW;
                _expandedHeight = targetH;

                int baseX;
                int baseY;
                if (leavingMiniBar) {
                    // Always anchor in-place from current MiniBar coordinates: expand down by default, up if docked near bottom
                    baseX = fromBar.Left;
                    int spaceBelow = wa.Bottom - fromBar.Top;
                    int spaceAbove = fromBar.Bottom - wa.Top;
                    if (spaceBelow >= targetH) {
                        _consoleExpandedUpward = false;
                        baseY = fromBar.Top;
                    } else if (spaceAbove >= targetH || spaceAbove > spaceBelow) {
                        _consoleExpandedUpward = true;
                        baseY = Math.Max(wa.Top, fromBar.Bottom - targetH);
                    } else {
                        _consoleExpandedUpward = false;
                        baseY = wa.Top;
                    }
                } else if (_hasSavedConsoleLocation) {
                    _consoleExpandedUpward = false;
                    baseX = _savedConsoleLocation.X;
                    baseY = _savedConsoleLocation.Y;
                } else if (leavingOrb) {
                    _consoleExpandedUpward = false;
                    int padPx = (_orbForm != null && !_orbForm.IsDisposed)
                        ? _orbForm.ShadowPadPx()
                        : Math.Max(4, (int)Math.Round(OrbOverlayForm.ORB_SHADOW_PAD_LOGICAL * _dpiScale));
                    int orbPx = OrbPx();
                    int discX = _orbLocation.X + padPx;
                    int discY = _orbLocation.Y + padPx;
                    baseX = _orbAnchorRight ? (discX + orbPx - targetW) : discX;
                    baseY = discY;
                } else {
                    _consoleExpandedUpward = false;
                    baseX = Left;
                    baseY = Top;
                }

                clamped = ClampToWorkingArea(baseX, baseY, targetW, targetH);
                _savedConsoleLocation = clamped;
                _hasSavedConsoleLocation = true;
                _consoleExpandAnchorBottom = clamped.Y + targetH;
                animateFromMiniBar = leavingMiniBar && _webview != null && IsHandleCreated && targetH > fromBar.Height + 4 && AreClientAnimationsEnabled();
                if (!animateFromOrb && !animateFromMiniBar) {
                    uint flags = leavingOrb ? SWP_SHOWWINDOW : (SWP_NOZORDER | SWP_NOACTIVATE);
                    IntPtr zAfter = leavingOrb ? (TopMost ? new IntPtr(-1) : new IntPtr(-2)) : IntPtr.Zero;
                    SetWindowPos(Handle, zAfter, clamped.X, clamped.Y, targetW, targetH, flags);
                    if (leavingOrb) {
                        ShowWindow(Handle, 5); // SW_SHOW
                    }
                }
            } finally {
                _inModeTransition = false;
            }

            if (animateFromOrb) {
                StartOrbToConsoleFade(new Rectangle(clamped.X, clamped.Y, targetW, targetH));
                return;
            }
            if (animateFromMiniBar) {
                StartMiniBarToConsoleAnim(fromBar, new Rectangle(clamped.X, clamped.Y, targetW, targetH), _consoleExpandedUpward);
                return;
            }
            SyncBounds();
            EmitHostState();
            EmitPersistentState(false);
        }

        private void SetSharedLogicalWidth(int logicalW) {
            int clampedLogical = Math.Max(MIN_SHARED_LOGICAL_WIDTH, Math.Min(MAX_SHARED_LOGICAL_WIDTH, logicalW));
            Rectangle wa = GetCurrentWorkingArea();
            int minW = MinSharedWidthPx();
            int maxW = Math.Max(minW, wa.Width);
            int targetW = Math.Max(minW, Math.Min(maxW, (int)Math.Round(clampedLogical * _dpiScale)));
            _sharedWidth = targetW;
            _sharedLogicalWidth = ClampLogicalWidth(targetW);

            if (_windowMode == WindowMode.MiniBar || (_windowMode == WindowMode.Console && WindowState == FormWindowState.Normal)) {
                _inModeTransition = true;
                try {
                    Point clamped = ClampToWorkingArea(Left, Top, targetW, Height);
                    SetWindowPos(Handle, IntPtr.Zero, clamped.X, clamped.Y, targetW, Height, SWP_NOZORDER | SWP_NOACTIVATE);
                    if (_windowMode == WindowMode.MiniBar) {
                        _savedMiniBarLocation = clamped;
                        _hasSavedMiniBarLocation = true;
                    } else {
                        _savedConsoleLocation = clamped;
                        _hasSavedConsoleLocation = true;
                    }
                } finally {
                    _inModeTransition = false;
                }
                SyncBounds();
            }
            EmitHostState();
            EmitPersistentState(false);
        }

        private void SetPinned(bool pinned) {
            TopMost = pinned;
            if (_windowMode == WindowMode.Orb && _orbForm != null && !_orbForm.IsDisposed) {
                _orbForm.SetTopMost(pinned);
            } else {
                SetWindowPos(Handle, pinned ? new IntPtr(-1) : new IntPtr(-2), 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
            }
            EmitHostState();
            EmitPersistentState(false);
        }

        private void ApplyTheme(bool dark) {
            _isDark = dark;
            BackColor = GetThemeBackColor(_isDark);
            int darkFlag = _isDark ? 1 : 0;
            try { DwmSetWindowAttribute(Handle, DWMWA_USE_IMMERSIVE_DARK_MODE, ref darkFlag, sizeof(int)); } catch {}
            ApplyWebViewBackgroundColor();
            UpdateOrbMenuTheme();
            if (_orbForm != null && !_orbForm.IsDisposed) {
                _orbForm.SetTheme(_isDark);
            }
        }

        private void EnsureOrbMenu() {
            if (_orbMenu != null) return;
            _orbMenu = new ContextMenuStrip {
                ShowImageMargin = true,
                ShowCheckMargin = false
            };

            var itemConsole = new ToolStripMenuItem("展开完整控制台");
            itemConsole.Click += delegate { EnterConsoleMode(); };

            var itemMiniBar = new ToolStripMenuItem("展开迷你状态条");
            itemMiniBar.Click += delegate { EnterMiniBarMode(_miniBarLogicalHeight); };

            _orbMenuPinItem = new ToolStripMenuItem("置顶固定");
            _orbMenuPinItem.Click += delegate { SetPinned(!TopMost); };

            var itemClose = new ToolStripMenuItem("关闭悬浮窗");
            itemClose.Click += delegate { RequestGracefulClose(); };

            _orbMenu.Items.Add(itemConsole);
            _orbMenu.Items.Add(itemMiniBar);
            _orbMenu.Items.Add(_orbMenuPinItem);
            _orbMenu.Items.Add(new ToolStripSeparator());
            _orbMenu.Items.Add(itemClose);

            UpdateOrbMenuTheme();
        }

        private void UpdateOrbMenuTheme() {
            if (_orbMenu == null) return;
            _orbMenu.Renderer = new OrbMenuRenderer(_isDark);
            _orbMenu.BackColor = _isDark ? Color.FromArgb(24, 25, 27) : Color.FromArgb(252, 252, 253);
            _orbMenu.ForeColor = _isDark ? Color.FromArgb(237, 238, 240) : Color.FromArgb(28, 32, 36);
        }

        private void ShowOrbContextMenu() {
            BeginInvoke((MethodInvoker)delegate {
                if (IsDisposed || !IsHandleCreated) return;
                EnsureOrbMenu();
                UpdateOrbMenuTheme();
                if (_orbMenuPinItem != null) {
                    _orbMenuPinItem.Checked = TopMost;
                    _orbMenuPinItem.Text = TopMost ? "取消置顶固定" : "置顶固定";
                }
                IntPtr targetHwnd = (_orbForm != null && !_orbForm.IsDisposed && _orbForm.Visible && _orbForm.IsHandleCreated)
                    ? _orbForm.Handle
                    : Handle;
                SetForegroundWindow(targetHwnd);
                Point pt = Cursor.Position;
                _orbMenu.Show(pt);
            });
        }

        private void UpdateOrbTip(string text) {
            string clean = (text ?? "").Replace('\u00b7', '|').Trim();
            _orbTipText = clean;
            if (_orbForm != null && !_orbForm.IsDisposed) {
                _orbForm.SetTip(_orbTipText);
            }
            if (_orbToolTip == null || IsDisposed || !IsHandleCreated) return;
            try {
                _orbToolTip.SetToolTip(this, _orbTipText);
            } catch {}
        }

        private void UpdateOrbStateFromJson(string json) {
            if (string.IsNullOrWhiteSpace(json)) return;
            try {
                var mRatio = Regex.Match(json, "\"ratio\"\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)");
                if (mRatio.Success) {
                    float r;
                    if (float.TryParse(mRatio.Groups[1].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out r)) {
                        _orbRatio = Math.Max(0.05f, Math.Min(1.0f, r));
                    }
                }
                var mHealth = Regex.Match(json, "\"health\"\\s*:\\s*\"([^\"]+)\"");
                if (mHealth.Success) {
                    string h = mHealth.Groups[1].Value.Trim().ToLowerInvariant();
                    if (h == "safe" || h == "warn" || h == "danger") _orbHealth = h;
                }
                var mActive = Regex.Match(json, "\"active\"\\s*:\\s*(true|false)");
                if (mActive.Success) {
                    _orbActiveTurn = string.Equals(mActive.Groups[1].Value, "true", StringComparison.OrdinalIgnoreCase);
                }
                var mTip = Regex.Match(json, "\"tip\"\\s*:\\s*\"((?:\\\\.|[^\"])*)\"");
                if (mTip.Success) {
                    string rawTip = Regex.Unescape(mTip.Groups[1].Value);
                    _orbTipText = rawTip.Replace('\u00b7', '|').Trim();
                }
                if (_orbForm != null && !_orbForm.IsDisposed) {
                    _orbForm.UpdateTelemetry(_orbRatio, _orbHealth, _orbActiveTurn, _orbTipText);
                }
            } catch {}
        }

        private void RequestGracefulClose() {
            PostJsonToWebView("{\"type\":\"host:action\",\"action\":\"request_close\"}");
            if (_closeFallbackTimer != null) {
                try { _closeFallbackTimer.Stop(); _closeFallbackTimer.Dispose(); } catch {}
                _closeFallbackTimer = null;
            }
            _closeFallbackTimer = new Timer { Interval = 180 };
            _closeFallbackTimer.Tick += delegate {
                if (_closeFallbackTimer != null) {
                    try { _closeFallbackTimer.Stop(); _closeFallbackTimer.Dispose(); } catch {}
                    _closeFallbackTimer = null;
                }
                if (!IsDisposed) {
                    try { Close(); } catch {}
                }
            };
            _closeFallbackTimer.Start();
        }

        private void EnsureVisibleAndPinned() {
            try {
                if (_windowMode == WindowMode.Orb) {
                    EnsureOrbForm();
                    if (_orbForm != null && !_orbForm.Visible) {
                        int canvasPx = _orbForm.CanvasPx();
                        Point clamped = ClampToWorkingArea(_orbLocation.X, _orbLocation.Y, canvasPx, canvasPx);
                        _orbLocation = clamped;
                        _hasOrbLocation = true;
                        _orbForm.ShowAt(clamped, TopMost);
                    }
                    if (IsHandleCreated && _webview != null) {
                        ShowWindow(Handle, 0);
                    }
                    return;
                }
                ForceBringToFront();
            } catch {}
        }

        private void ForceBringToFront() {
            IntPtr fg = IntPtr.Zero;
            uint fgThread = 0;
            uint curThread = 0;
            bool attached = false;
            try {
                fg = GetForegroundWindow();
                if (fg != IntPtr.Zero && fg != Handle) {
                    uint pid;
                    fgThread = GetWindowThreadProcessId(fg, out pid);
                    curThread = GetCurrentThreadId();
                    if (fgThread != 0 && fgThread != curThread) {
                        attached = AttachThreadInput(fgThread, curThread, true);
                    }
                }
                bool wantTop = TopMost;
                ShowWindow(Handle, 5); // SW_SHOW (overrides inherited STARTUPINFO SW_HIDE from windowsHide:true)
                TopMost = false;
                TopMost = true;
                SetWindowPos(Handle, new IntPtr(-1), 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_SHOWWINDOW);
                Activate();
                BringToFront();
                SetForegroundWindow(Handle);
                if (!wantTop) {
                    TopMost = false;
                    SetWindowPos(Handle, new IntPtr(-2), 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_SHOWWINDOW);
                }
            } catch {}
            finally {
                if (attached && fgThread != 0 && curThread != 0) {
                    try { AttachThreadInput(fgThread, curThread, false); } catch {}
                }
            }
        }

        protected override void OnHandleCreated(EventArgs e) {
            base.OnHandleCreated(e);
            RefreshWindowDpiScale();
            ApplyDwmChrome();
            if (_focusEvent == null) {
                try {
                    string pfx = string.IsNullOrWhiteSpace(_focusEventPrefix) ? @"Local\ContextCacheFocus_" : _focusEventPrefix;
                    string evName = pfx + Process.GetCurrentProcess().Id;
                    _focusEvent = new System.Threading.EventWaitHandle(false, System.Threading.EventResetMode.AutoReset, evName);
                    _focusWaitHandle = System.Threading.ThreadPool.RegisterWaitForSingleObject(_focusEvent, (state, timedOut) => {
                        if (!IsDisposed && IsHandleCreated) {
                            try {
                                BeginInvoke((MethodInvoker)delegate {
                                    if (_windowMode == WindowMode.Orb) EnterConsoleMode();
                                    ForceBringToFront();
                                });
                            } catch {}
                        }
                    }, null, -1, false);
                } catch {}
            }
        }

        protected override void OnLoad(EventArgs e) {
            base.OnLoad(e);
            ApplyDwmChrome();
            if (_initialMode == WindowMode.MiniBar) {
                int barH = MiniBarHeightPx();
                Point clamped = ClampToWorkingArea(Left, Top, _sharedWidth, barH);
                _inModeTransition = true;
                try {
                    SetWindowPos(Handle, IntPtr.Zero, clamped.X, clamped.Y, _sharedWidth, barH, SWP_NOZORDER | SWP_NOACTIVATE);
                    _savedMiniBarLocation = clamped;
                    _hasSavedMiniBarLocation = true;
                } finally {
                    _inModeTransition = false;
                }
            } else if (_initialMode == WindowMode.Orb) {
                SetFormLayeredAlpha(0);
                EnterOrbMode();
            }
            InitWebView();
        }

        private bool _readyEmitted = false;
        private volatile bool _stopControlReader = false;

        private bool IsValidLoopbackReloadUrl(string rawUrl) {
            if (string.IsNullOrWhiteSpace(rawUrl)) return false;
            if (rawUrl.IndexOfAny(new char[] { '\r', '\n', '\0', '\t', ' ' }) >= 0) return false;
            Uri uri;
            if (!Uri.TryCreate(rawUrl, UriKind.Absolute, out uri)) return false;
            if (!string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase)) return false;
            if (!string.Equals(uri.Host, "127.0.0.1", StringComparison.Ordinal)) return false;
            if (!string.IsNullOrEmpty(uri.UserInfo)) return false;
            if (uri.Port <= 0 || uri.Port > 65535) return false;
            if (!string.Equals(uri.AbsolutePath, "/", StringComparison.Ordinal)) return false;
            if (string.IsNullOrEmpty(uri.Query) || uri.Query.IndexOf("token=", StringComparison.Ordinal) < 0) return false;
            return true;
        }

        private void StartControlPipeReader() {
            if (!Console.IsInputRedirected) return;
            System.Threading.Thread t = new System.Threading.Thread(() => {
                try {
                    string line;
                    while (!_stopControlReader && (line = Console.In.ReadLine()) != null) {
                        string cmd = line.Trim();
                        if (cmd.Length == 0) continue;
                        if (cmd.StartsWith("RELOAD_URL:", StringComparison.Ordinal)) {
                            string newUrl = cmd.Substring(11);
                            if (IsValidLoopbackReloadUrl(newUrl) && !IsDisposed) {
                                try {
                                    BeginInvoke(new Action(() => {
                                        try {
                                            if (!IsDisposed && _webview != null) {
                                                _url = newUrl;
                                                int navHr = _webview.Navigate(newUrl);
                                                try {
                                                    if (navHr == 0) {
                                                        Console.Out.WriteLine("RELOADED:nav_started");
                                                    } else {
                                                        Console.Out.WriteLine("RELOADED:nav_failed:hr=0x" + navHr.ToString("X8"));
                                                    }
                                                    Console.Out.Flush();
                                                } catch {}
                                            }
                                        } catch {}
                                    }));
                                } catch {}
                            }
                        } else if (cmd.StartsWith("HOST_STATUS:", StringComparison.Ordinal)) {
                            string statusJson = cmd.Substring(12).Trim();
                            if (statusJson.StartsWith("{", StringComparison.Ordinal) && statusJson.EndsWith("}", StringComparison.Ordinal) && !IsDisposed) {
                                try {
                                    BeginInvoke(new Action(() => {
                                        try {
                                            if (!IsDisposed && _webview != null) {
                                                PostJsonToWebView("{\"type\":\"host:status\",\"payload\":" + statusJson + "}");
                                            }
                                        } catch {}
                                    }));
                                } catch {}
                            }
                        } else if (string.Equals(cmd, "QUERY_STATE", StringComparison.Ordinal)) {
                            if (!IsDisposed) {
                                try {
                                    BeginInvoke(new Action(() => {
                                        try { if (!IsDisposed) EmitPersistentState(false); } catch {}
                                    }));
                                } catch {}
                            }
                        } else if (string.Equals(cmd, "CLOSE", StringComparison.Ordinal)) {
                            if (!IsDisposed) {
                                try {
                                    BeginInvoke(new Action(() => {
                                        try { if (!IsDisposed) Close(); } catch {}
                                    }));
                                } catch {}
                            }
                            break;
                        }
                    }
                } catch {}
            });
            t.IsBackground = true;
            t.Name = "HubControlPipeReader";
            t.Start();
        }

        protected override void OnShown(EventArgs e) {
            base.OnShown(e);
            EnsureVisibleAndPinned();
            if (!_readyEmitted && _initialMode == WindowMode.Console && _initialMaximized && WindowState != FormWindowState.Maximized) {
                WindowState = FormWindowState.Maximized;
            }
            SyncBounds();
            if (!_readyEmitted) {
                _readyEmitted = true;
                StartControlPipeReader();
                try {
                    Console.Out.WriteLine("READY:" + Handle.ToInt64());
                    Console.Out.Flush();
                } catch {}
            }
        }

        protected override void OnResize(EventArgs e) {
            base.OnResize(e);
            if (!_inModeTransition) {
                if (_windowMode == WindowMode.Console && WindowState == FormWindowState.Normal) {
                    if (Width >= MinSharedWidthPx()) {
                        _sharedWidth = Width;
                        _sharedLogicalWidth = ClampLogicalWidth(Width);
                    }
                    if (Height >= MinConsoleHeightPx()) {
                        _expandedHeight = Height;
                        _expandedLogicalHeight = ClampLogicalHeight(Height);
                    }
                } else if (_windowMode == WindowMode.MiniBar) {
                    if (Width >= MinSharedWidthPx()) {
                        _sharedWidth = Width;
                        _sharedLogicalWidth = ClampLogicalWidth(Width);
                    }
                }
            }
            SyncBounds();
        }

        protected override void OnFormClosing(FormClosingEventArgs e) {
            if (!_closingStateEmitted) {
                _closingStateEmitted = true;
                if (_windowMode == WindowMode.Orb) {
                    if (_orbForm != null && !_orbForm.IsDisposed) {
                        _orbLocation = _orbForm.Location;
                        _hasOrbLocation = true;
                    }
                } else if (_windowMode == WindowMode.MiniBar) {
                    if (Width >= MinSharedWidthPx()) {
                        _sharedWidth = Width;
                        _sharedLogicalWidth = ClampLogicalWidth(Width);
                    }
                    _savedMiniBarLocation = Location;
                    _hasSavedMiniBarLocation = true;
                } else if (WindowState == FormWindowState.Normal) {
                    if (Width >= MinSharedWidthPx()) {
                        _sharedWidth = Width;
                        _sharedLogicalWidth = ClampLogicalWidth(Width);
                    }
                    if (Height >= MinConsoleHeightPx()) {
                        _expandedHeight = Height;
                        _expandedLogicalHeight = ClampLogicalHeight(Height);
                    }
                    _savedConsoleLocation = Location;
                    _hasSavedConsoleLocation = true;
                }
                EmitPersistentState(true);
            }
            base.OnFormClosing(e);
        }

        protected override void OnLocationChanged(EventArgs e) {
            base.OnLocationChanged(e);
            if (_controller != null) {
                try { _controller.NotifyParentWindowPositionChanged(); } catch {}
            }
        }

        protected override void OnFormClosed(FormClosedEventArgs e) {
            _stopControlReader = true;
            CancelMorphAnimation();
            if (_closeFallbackTimer != null) {
                try { _closeFallbackTimer.Stop(); _closeFallbackTimer.Dispose(); } catch {}
                _closeFallbackTimer = null;
            }
            if (_focusWaitHandle != null) {
                try { _focusWaitHandle.Unregister(null); } catch {}
                _focusWaitHandle = null;
            }
            if (_focusEvent != null) {
                try { _focusEvent.Dispose(); } catch {}
                _focusEvent = null;
            }
            if (_orbMenu != null) {
                try { _orbMenu.Dispose(); } catch {}
                _orbMenu = null;
            }
            if (_orbToolTip != null) {
                try { _orbToolTip.Dispose(); } catch {}
                _orbToolTip = null;
            }
            if (_orbForm != null) {
                try { _orbForm.AllowAndDispose(); } catch {}
                _orbForm = null;
            }
            if (_controller != null) {
                try { _controller.put_IsVisible(0); } catch {}
                try { _controller.Close(); } catch {}
            }
            if (_webview != null) {
                try { Marshal.FinalReleaseComObject(_webview); } catch {}
                _webview = null;
            }
            if (_controller != null) {
                try { Marshal.FinalReleaseComObject(_controller); } catch {}
                _controller = null;
            }
            if (_hIcon != IntPtr.Zero) {
                try { DestroyIcon(_hIcon); } catch {}
                _hIcon = IntPtr.Zero;
            }
            try {
                Console.Out.WriteLine("CLOSED");
                Console.Out.Flush();
            } catch {}
            base.OnFormClosed(e);
            try { Application.ExitThread(); } catch {}
        }

        private static string FindEmbeddedWebViewDll() {
            string[] roots = new[] {
                @"C:\Program Files (x86)\Microsoft\EdgeWebView\Application",
                @"C:\Program Files\Microsoft\EdgeWebView\Application"
            };
            string arch = Environment.Is64BitProcess ? "x64" : "x86";
            foreach (var root in roots) {
                if (!Directory.Exists(root)) continue;
                var dirs = Directory.GetDirectories(root)
                    .Select(Path.GetFileName)
                    .Where(n => !string.IsNullOrEmpty(n) && char.IsDigit(n[0]))
                    .OrderByDescending(n => n)
                    .ToArray();
                foreach (var ver in dirs) {
                    string dll = Path.Combine(root, ver, "EBWebView", arch, "EmbeddedBrowserWebView.dll");
                    if (File.Exists(dll)) return dll;
                }
            }
            return null;
        }

        private void FailAndClose(string reason) {
            try {
                Console.Error.WriteLine("HOST_ERR:" + reason);
                Console.Error.Flush();
            } catch {}
            Environment.ExitCode = 1;
            if (!IsDisposed) {
                if (IsHandleCreated) {
                    try { BeginInvoke((MethodInvoker)delegate { if (!IsDisposed) Close(); }); } catch {}
                } else {
                    try { Close(); } catch {}
                }
            }
        }

        private static System.Collections.Generic.List<string> TokenizeBrowserArgs(string raw) {
            var tokens = new System.Collections.Generic.List<string>();
            if (string.IsNullOrWhiteSpace(raw)) return tokens;
            var cur = new System.Text.StringBuilder();
            bool inQuotes = false;
            bool escaped = false;
            for (int i = 0; i < raw.Length; i++) {
                char ch = raw[i];
                if (escaped) {
                    cur.Append(ch);
                    escaped = false;
                    continue;
                }
                if (ch == '\\' && inQuotes && i + 1 < raw.Length && (raw[i + 1] == '"' || raw[i + 1] == '\\')) {
                    cur.Append(ch);
                    escaped = true;
                    continue;
                }
                if (ch == '"') {
                    inQuotes = !inQuotes;
                    cur.Append(ch);
                    continue;
                }
                if (char.IsWhiteSpace(ch) && !inQuotes) {
                    if (cur.Length > 0) {
                        tokens.Add(cur.ToString());
                        cur.Length = 0;
                    }
                    continue;
                }
                cur.Append(ch);
            }
            if (cur.Length > 0) tokens.Add(cur.ToString());
            return tokens;
        }

        private static string UnquoteArgValue(string val) {
            if (string.IsNullOrEmpty(val)) return "";
            if (val.Length >= 2 && val[0] == '"' && val[val.Length - 1] == '"') {
                return val.Substring(1, val.Length - 2);
            }
            return val;
        }

        public static string MergeOfflineWebViewArgs(string existing) {
            string[] requiredSimpleFlags = new[] {
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-default-apps",
                "--disable-domain-reliability",
                "--disable-breakpad",
                "--disable-client-side-phishing-detection",
                "--disable-sync",
                "--no-first-run",
                "--no-default-browser-check",
                "--no-pings",
                "--safebrowsing-disable-auto-update",
                "--disable-quic"
            };
            string[] requiredDisabledFeatures = new[] {
                "msSmartScreenProtection",
                "msEdgeAutofill",
                "msEdgeCollections",
                "msEdgeHubApps",
                "msEdgeShopping",
                "msEdgeTranslate",
                "msEdgeComponentUpdater",
                "msEdgeDomainActions",
                "OptimizationHints",
                "OptimizationGuideModelDownloading",
                "MediaRouter",
                "AutofillServerCommunication",
                "CertificateTransparencyComponentUpdater",
                "Translate"
            };
            const string defaultHostResolverRule = "--host-resolver-rules=\"MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost\"";

            var simpleFlagSet = new System.Collections.Generic.HashSet<string>(requiredSimpleFlags, StringComparer.OrdinalIgnoreCase);
            var seenSimple = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var features = new System.Collections.Generic.List<string>();
            var seenFeatures = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var output = new System.Collections.Generic.List<string>();
            bool hasHostResolverRules = false;
            bool hasDisableFeatures = false;

            var tokens = TokenizeBrowserArgs(existing);
            for (int i = 0; i < tokens.Count; i++) {
                string tok = tokens[i];
                if (simpleFlagSet.Contains(tok)) {
                    if (seenSimple.Add(tok)) output.Add(tok);
                    continue;
                }
                if (tok.StartsWith("--disable-features=", StringComparison.OrdinalIgnoreCase)) {
                    hasDisableFeatures = true;
                    string rawVal = UnquoteArgValue(tok.Substring("--disable-features=".Length));
                    string[] parts = rawVal.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
                    for (int j = 0; j < parts.Length; j++) {
                        string feat = parts[j].Trim();
                        if (feat.Length > 0 && seenFeatures.Add(feat)) {
                            features.Add(feat);
                        }
                    }
                    continue;
                }
                if (tok.StartsWith("--host-resolver-rules=", StringComparison.OrdinalIgnoreCase)) {
                    if (!hasHostResolverRules) {
                        hasHostResolverRules = true;
                        output.Add(tok);
                    }
                    continue;
                }
                output.Add(tok);
            }

            for (int i = 0; i < requiredSimpleFlags.Length; i++) {
                string flag = requiredSimpleFlags[i];
                if (seenSimple.Add(flag)) output.Add(flag);
            }

            for (int i = 0; i < requiredDisabledFeatures.Length; i++) {
                string feat = requiredDisabledFeatures[i];
                if (seenFeatures.Add(feat)) features.Add(feat);
            }
            if (features.Count > 0 || !hasDisableFeatures) {
                output.Add("--disable-features=" + string.Join(",", features.ToArray()));
            }

            if (!hasHostResolverRules) {
                output.Add(defaultHostResolverRule);
            }

            return string.Join(" ", output.ToArray());
        }

        private static void ApplyOfflineWebViewArgs() {
            try {
                string existing = Environment.GetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") ?? "";
                string merged = MergeOfflineWebViewArgs(existing);
                Environment.SetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged, EnvironmentVariableTarget.Process);
            } catch {}
        }

        private void InitWebView() {
            try {
                ApplyOfflineWebViewArgs();
                string dllPath = FindEmbeddedWebViewDll();
                if (string.IsNullOrEmpty(dllPath)) {
                    FailAndClose("EmbeddedBrowserWebView.dll not found");
                    return;
                }
                IntPtr hMod = LoadLibrary(dllPath);
                if (hMod == IntPtr.Zero) { FailAndClose("LoadLibrary failed"); return; }
                IntPtr proc = GetProcAddress(hMod, "CreateWebViewEnvironmentWithOptionsInternal");
                if (proc == IntPtr.Zero) { FailAndClose("CreateWebViewEnvironmentWithOptionsInternal missing"); return; }

                var createEnv = (CreateEnvInternalDel)Marshal.GetDelegateForFunctionPointer(proc, typeof(CreateEnvInternalDel));
                string udf = string.IsNullOrWhiteSpace(_userDataDir)
                    ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".context-cache", "runtime", "webview2")
                    : _userDataDir;
                Directory.CreateDirectory(udf);
                int hr = createEnv(true, 0, udf, IntPtr.Zero, this);
                if (hr != 0) FailAndClose("createEnv hr=0x" + hr.ToString("X8"));
            } catch (Exception ex) {
                FailAndClose("InitWebView exception: " + ex.Message);
            }
        }

        public int Invoke(int errorCode, ICoreWebView2Environment env) {
            if (errorCode != 0 || env == null || IsDisposed) {
                if (!IsDisposed) FailAndClose("env error=0x" + errorCode.ToString("X8"));
                return 0;
            }
            env.CreateCoreWebView2Controller(Handle, this);
            return 0;
        }

        public int Invoke(int errorCode, ICoreWebView2Controller controller) {
            if (errorCode != 0 || controller == null || IsDisposed) {
                if (!IsDisposed) FailAndClose("controller error=0x" + errorCode.ToString("X8"));
                return 0;
            }
            _controller = controller;
            ApplyWebViewBackgroundColor();
            SyncBounds();
            _controller.put_IsVisible(1);
            _controller.get_CoreWebView2(out _webview);
            if (_webview != null) {
                long token;
                _webview.add_WebMessageReceived(this, out token);
                long navToken;
                _webview.add_NavigationCompleted(this, out navToken);
                _webview.Navigate(_url);
            }
            EnsureVisibleAndPinned();
            return 0;
        }

        public int Invoke(ICoreWebView2 sender, ICoreWebView2WebMessageReceivedEventArgs args) {
            if (IsDisposed) return 0;
            string msg = null;
            try { args.TryGetWebMessageAsString(out msg); } catch {}
            if (string.IsNullOrEmpty(msg)) return 0;

            if (msg == "drag") {
                BeginNativeNcInteraction(HTCAPTION);
            } else if (msg.StartsWith("resize:")) {
                int ht;
                if (int.TryParse(msg.Substring(7), out ht) && ht >= 10 && ht <= 17) {
                    BeginNativeNcInteraction(ht);
                }
            } else if (msg == "mode:console" || msg == "collapse:0") {
                EnterConsoleMode();
            } else if (msg == "mode:minibar") {
                EnterMiniBarMode(DEFAULT_MINIBAR_LOGICAL_HEIGHT);
            } else if (msg.StartsWith("mode:minibar:")) {
                int hVal;
                if (int.TryParse(msg.Substring(13), out hVal) && hVal > 0) {
                    EnterMiniBarMode(hVal);
                } else {
                    EnterMiniBarMode(DEFAULT_MINIBAR_LOGICAL_HEIGHT);
                }
            } else if (msg == "mode:orb" || msg == "minimize") {
                EnterOrbMode();
            } else if (msg == "collapse:1" || msg.StartsWith("collapse:1:")) {
                // Backward-compatible route to MiniBar while strictly ignoring legacy targetW to preserve _sharedWidth
                int barLogicalH = DEFAULT_MINIBAR_LOGICAL_HEIGHT;
                if (msg.Length > 11) {
                    string[] parts = msg.Substring(11).Split(':');
                    int customH;
                    if (parts.Length >= 1 && int.TryParse(parts[0], out customH) && customH >= 36 && customH <= 120) {
                        barLogicalH = customH;
                    }
                }
                EnterMiniBarMode(barLogicalH);
            } else if (msg == "min" || msg == "collapse:toggle") {
                if (_windowMode == WindowMode.Console) {
                    EnterMiniBarMode(DEFAULT_MINIBAR_LOGICAL_HEIGHT);
                } else {
                    EnterConsoleMode();
                }
            } else if (msg.StartsWith("setwidth:")) {
                int logicalW;
                if (int.TryParse(msg.Substring(9), out logicalW) && logicalW > 0) {
                    SetSharedLogicalWidth(logicalW);
                }
            } else if (msg == "orb:menu") {
                ShowOrbContextMenu();
            } else if (msg.StartsWith("orb:tip:")) {
                UpdateOrbTip(msg.Substring(8));
            } else if (msg.StartsWith("orb:state:")) {
                UpdateOrbStateFromJson(msg.Substring(10));
            } else if (msg == "pin:1") {
                SetPinned(true);
            } else if (msg == "pin:0") {
                SetPinned(false);
            } else if (msg == "max") {
                if (_windowMode == WindowMode.MiniBar || _windowMode == WindowMode.Orb) {
                    EnterConsoleMode();
                } else {
                    if (WindowState == FormWindowState.Normal) {
                        if (Width >= MinSharedWidthPx()) {
                            _sharedWidth = Width;
                            _sharedLogicalWidth = ClampLogicalWidth(Width);
                        }
                        if (Height >= MinConsoleHeightPx()) {
                            _expandedHeight = Height;
                            _expandedLogicalHeight = ClampLogicalHeight(Height);
                        }
                        _savedConsoleLocation = Location;
                        _hasSavedConsoleLocation = true;
                    }
                    WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                    SyncBounds();
                    EmitHostState();
                    EmitPersistentState(false);
                }
            } else if (msg == "theme:dark") {
                ApplyTheme(true);
            } else if (msg == "theme:light") {
                ApplyTheme(false);
            } else if (msg == "state:sync") {
                EmitHostState();
            } else if (msg == "cmd:shutdown_hub") {
                try {
                    Console.Out.WriteLine("CMD:SHUTDOWN_HUB");
                    Console.Out.Flush();
                } catch {}
            } else if (msg == "cmd:retry_recovery") {
                try {
                    Console.Out.WriteLine("CMD:RETRY_RECOVERY");
                    Console.Out.Flush();
                } catch {}
            } else if (msg.StartsWith("ui:data_applied:")) {
                try {
                    Console.Out.WriteLine("UI_DATA_APPLIED:" + msg.Substring(16));
                    Console.Out.Flush();
                } catch {}
            } else if (msg == "close") {
                Close();
            }
            return 0;
        }

        public int Invoke(ICoreWebView2 sender, ICoreWebView2NavigationCompletedEventArgs args) {
            if (IsDisposed) return 0;
            try {
                int isSuccess = 0;
                int webErr = 0;
                ulong navId = 0;
                if (args != null) {
                    args.get_IsSuccess(out isSuccess);
                    args.get_WebErrorStatus(out webErr);
                    args.get_NavigationId(out navId);
                }
                string json = string.Format(
                    CultureInfo.InvariantCulture,
                    "{{\"ok\":{0},\"webErrorStatus\":{1},\"navigationId\":{2}}}",
                    isSuccess != 0 ? "true" : "false",
                    webErr,
                    navId
                );
                Console.Out.WriteLine("NAV_COMPLETED:" + json);
                Console.Out.Flush();
            } catch {}
            return 0;
        }
    }

    public static class HostProgram {
        private static bool IsFlag(string arg, string name) {
            if (string.IsNullOrEmpty(arg)) return false;
            string trimmed = arg.TrimStart('-');
            return string.Equals(trimmed, name, StringComparison.OrdinalIgnoreCase);
        }

        [STAThread]
        public static int Main(string[] args) {
            string url = "";
            int width = 460;
            int height = 720;
            int posX = -99999;
            int posY = -99999;
            int topMost = 1;
            string theme = "light";
            string userDataDir = "";
            string mode = "console";
            int orbX = -99999;
            int orbY = -99999;
            int miniBarX = -99999;
            int miniBarY = -99999;
            int maximized = 0;
            string focusEventPrefix = @"Local\ContextCacheFocus_";

            if (args != null) {
                for (int i = 0; i < args.Length; i++) {
                    string a = args[i];
                    string next = (i + 1 < args.Length) ? args[i + 1] : null;
                    int parsedInt;
                    if (IsFlag(a, "Url") && next != null) {
                        url = next; i++;
                    } else if (IsFlag(a, "Width") && next != null && int.TryParse(next, out parsedInt)) {
                        width = parsedInt; i++;
                    } else if (IsFlag(a, "Height") && next != null && int.TryParse(next, out parsedInt)) {
                        height = parsedInt; i++;
                    } else if (IsFlag(a, "PosX") && next != null && int.TryParse(next, out parsedInt)) {
                        posX = parsedInt; i++;
                    } else if (IsFlag(a, "PosY") && next != null && int.TryParse(next, out parsedInt)) {
                        posY = parsedInt; i++;
                    } else if (IsFlag(a, "TopMost") && next != null && int.TryParse(next, out parsedInt)) {
                        topMost = parsedInt; i++;
                    } else if (IsFlag(a, "Theme") && next != null) {
                        theme = next; i++;
                    } else if (IsFlag(a, "UserDataDir") && next != null) {
                        userDataDir = next; i++;
                    } else if (IsFlag(a, "Mode") && next != null) {
                        mode = next; i++;
                    } else if (IsFlag(a, "OrbX") && next != null && int.TryParse(next, out parsedInt)) {
                        orbX = parsedInt; i++;
                    } else if (IsFlag(a, "OrbY") && next != null && int.TryParse(next, out parsedInt)) {
                        orbY = parsedInt; i++;
                    } else if (IsFlag(a, "MiniBarX") && next != null && int.TryParse(next, out parsedInt)) {
                        miniBarX = parsedInt; i++;
                    } else if (IsFlag(a, "MiniBarY") && next != null && int.TryParse(next, out parsedInt)) {
                        miniBarY = parsedInt; i++;
                    } else if (IsFlag(a, "Maximized") && next != null && int.TryParse(next, out parsedInt)) {
                        maximized = parsedInt; i++;
                    } else if (IsFlag(a, "FocusEventPrefix") && next != null) {
                        focusEventPrefix = next; i++;
                    }
                }
            }

            if (string.IsNullOrWhiteSpace(url)) {
                try {
                    Console.Error.WriteLine("HOST_ERR:Missing required -Url parameter");
                    Console.Error.Flush();
                } catch {}
                return 1;
            }

            FloatingForm.HideHostConsole();
            FloatingForm.EnableDpiAwareness();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool isDark = string.Equals(theme, "dark", StringComparison.OrdinalIgnoreCase);
            bool isTopMost = (topMost != 0);
            bool isMaximized = (maximized != 0);
            FloatingForm form = null;
            try {
                form = new FloatingForm(url, width, height, posX, posY, isTopMost, isDark, userDataDir, mode, orbX, orbY, miniBarX, miniBarY, isMaximized, focusEventPrefix);
                form.Show();
                Application.Run(form);
            } catch (Exception ex) {
                try {
                    Console.Error.WriteLine("HOST_ERR:Unhandled host exception: " + ex.Message);
                    Console.Error.Flush();
                } catch {}
                return 1;
            } finally {
                if (form != null && !form.IsDisposed) {
                    try { form.Dispose(); } catch {}
                }
                try { Console.Out.Flush(); } catch {}
                try { Console.Error.Flush(); } catch {}
            }
            return Environment.ExitCode;
        }
    }
}
"@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Core
[ContextCacheHost.FloatingForm]::HideHostConsole()
[ContextCacheHost.FloatingForm]::EnableDpiAwareness()
[System.Windows.Forms.Application]::EnableVisualStyles()
[System.Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false)

$isDark = ($Theme -eq 'dark')
$isTopMost = ($TopMost -ne 0)
$isMaximized = ($Maximized -ne 0)
$form = New-Object ContextCacheHost.FloatingForm($Url, $Width, $Height, $PosX, $PosY, $isTopMost, $isDark, $UserDataDir, $Mode, $OrbX, $OrbY, $MiniBarX, $MiniBarY, $isMaximized, $FocusEventPrefix)
$form.Show()
try {
  [System.Windows.Forms.Application]::Run($form)
} finally {
  if ($form -and -not $form.IsDisposed) {
    try { $form.Dispose() } catch {}
  }
  try { [Console]::Out.Flush() } catch {}
  try { [Console]::Error.Flush() } catch {}
}
exit ([Environment]::ExitCode)
