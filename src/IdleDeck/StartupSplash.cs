using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Reflection;
using System.Runtime.InteropServices;

namespace IdleDeck;

internal sealed class StartupSplash : Control
{
    private const uint GetClientAreaAnimation = 0x1042;
    private readonly System.Windows.Forms.Timer animation = new() { Interval = 40 };
    private readonly Stopwatch elapsed = new();
    private readonly Font headingFont = new("Segoe UI", 34, FontStyle.Bold, GraphicsUnit.Pixel);
    private readonly Font statusFont = new("Segoe UI", 14, FontStyle.Regular, GraphicsUnit.Pixel);
    private readonly StringFormat centered = new() { Alignment = StringAlignment.Center };
    private readonly string status = AppLanguage.Text("Carregando suas contas…");
    private readonly Bitmap mascot;
    private bool animated;

    public StartupSplash()
    {
        Dock = DockStyle.Fill;
        TabStop = false;
        AccessibleRole = AccessibleRole.Pane;
        AccessibleName = $"GhostDeck. {status}";
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer
            | ControlStyles.Opaque | ControlStyles.ResizeRedraw, true);
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("ui/ghostdeck.png")
            ?? throw new InvalidOperationException("O mascote do GhostDeck não foi encontrado.");
        using var original = Image.FromStream(stream);
        mascot = new Bitmap(original, 256, 256);
        animation.Tick += (_, _) => Invalidate();
    }

    public void Start()
    {
        animated = !SystemInformation.HighContrast
            && (!SystemParametersInfo(GetClientAreaAnimation, 0, out var enabled, 0) || enabled);
        if (animated)
        {
            elapsed.Start();
            animation.Start();
        }
        Invalidate();
        Update();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var graphics = e.Graphics;
        var highContrast = SystemInformation.HighContrast;
        var light = WindowTheme.IsLight;
        var background = highContrast ? SystemColors.Window : BackColor;
        graphics.Clear(background);
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
        graphics.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        graphics.TranslateTransform(ClientSize.Width / 2f, ClientSize.Height / 2f);
        var dpi = DeviceDpi / 96f;
        graphics.ScaleTransform(dpi, dpi);

        using var badge = new GraphicsPath();
        badge.AddRoundedRectangle(new RectangleF(-55, -131, 110, 110), new SizeF(27, 27));
        if (!highContrast)
        {
            using var halo = new GraphicsPath();
            halo.AddEllipse(-278, -248, 556, 436);
            using var glow = new PathGradientBrush(halo)
            {
                CenterColor = light ? Color.FromArgb(227, 219, 247) : Color.FromArgb(40, 36, 49),
                SurroundColors = [background],
                CenterPoint = new PointF(0, -70)
            };
            graphics.FillPath(glow, halo);
        }

        using var tile = new LinearGradientBrush(new PointF(0, -132), new PointF(0, -20),
            highContrast ? background : light ? Color.FromArgb(250, 247, 255) : Color.FromArgb(56, 51, 65),
            highContrast ? background : light ? Color.FromArgb(218, 210, 238) : Color.FromArgb(31, 29, 36));
        using var outline = new Pen(highContrast ? SystemColors.WindowText : light ? Color.FromArgb(173, 159, 199) : Color.FromArgb(86, 79, 99));
        graphics.FillPath(tile, badge);
        graphics.DrawPath(outline, badge);

        var seconds = elapsed.Elapsed.TotalSeconds;
        var lift = (float)Math.Sin(seconds * 3.1) * 3;
        graphics.DrawImage(mascot, new RectangleF(-47, -123 + lift, 94, 94));

        using var title = new SolidBrush(highContrast ? SystemColors.WindowText : light ? WindowTheme.Foreground : Color.FromArgb(248, 247, 251));
        using var caption = new SolidBrush(highContrast ? SystemColors.WindowText : light ? Color.FromArgb(84, 75, 106) : Color.FromArgb(186, 182, 197));
        graphics.DrawString("GhostDeck", headingFont, title, new PointF(0, -4), centered);
        graphics.DrawString(status, statusFont, caption, new PointF(0, 47), centered);

        using var track = new Pen(highContrast ? SystemColors.GrayText : light ? Color.FromArgb(201, 191, 221) : Color.FromArgb(57, 53, 65), 3)
            { StartCap = LineCap.Round, EndCap = LineCap.Round };
        using var accent = new Pen(highContrast ? SystemColors.Highlight : light ? Color.FromArgb(100, 74, 151) : Color.FromArgb(215, 204, 237), 3)
            { StartCap = LineCap.Round, EndCap = LineCap.Round };
        graphics.DrawLine(track, -69, 81, 69, 81);
        var progress = animated ? (1 - Math.Cos(seconds * 3.6)) / 2 : 0.5;
        var position = -69 + (float)progress * 97;
        graphics.DrawLine(accent, position, 81, position + 41, 81);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            animation.Dispose();
            mascot.Dispose();
            headingFont.Dispose();
            statusFont.Dispose();
            centered.Dispose();
        }
        base.Dispose(disposing);
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SystemParametersInfo(uint action, uint parameter, [MarshalAs(UnmanagedType.Bool)] out bool value, uint flags);
}
