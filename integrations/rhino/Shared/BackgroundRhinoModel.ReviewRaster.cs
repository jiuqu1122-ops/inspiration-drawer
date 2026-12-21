using System.Drawing.Imaging;
using System.Runtime.InteropServices;

namespace InspirationDrawer.Rhino;

internal static partial class BackgroundRhinoModel
{
    // Deliberately independent of Rhino views, OpenGL, display settings and document cameras.
    internal readonly record struct ReviewPoint(double X, double Y, double Z);
    internal readonly record struct ReviewTriangle(ReviewPoint A, ReviewPoint B, ReviewPoint C, int Argb, int Part,
        int ArgbB = 0, int ArgbC = 0);
    internal static int LitColor(Color color, double nx, double ny, double nz)
    {
        var shade = 0.55 + 0.43 * Math.Abs(0.24 * nx - 0.45 * ny + 0.85 * nz);
        int Channel(byte component) => (int)((20 + 0.87 * component) * shade);
        return Color.FromArgb(Channel(color.R), Channel(color.G), Channel(color.B)).ToArgb();
    }

    private const double StudioSin = .42;
    private static readonly double StudioCos = Math.Sqrt(1 - StudioSin * StudioSin);

    // Matte studio lighting for the chat card. Keep review colors and the four
    // technical projections independent of this presentation view.
    internal static int StudioColor(Color color, double nx, double ny, double nz)
    {
        var right = .8 * nx + .6 * ny;
        var toward = .6 * nx - .8 * ny;
        var facing = StudioCos * toward + StudioSin * nz;
        // Two-sided surfaces and opposite winding should see the same studio.
        if (facing < 0) (right, toward, nz) = (-right, -toward, -nz);
        var light = Math.Clamp(-.55 * right + .46 * toward + .70 * nz, 0, 1);
        var sky = Math.Max(0, nz);
        var softbox = Math.Pow(Math.Clamp(-.38 * right + .66 * toward + .647 * nz, 0, 1), 22);
        var rim = Math.Pow(Math.Clamp(.92 * right + .25 * toward + .30 * nz, 0, 1), 24);
        var fresnel = Math.Pow(1 - Math.Min(1, Math.Abs(facing)), 4);
        var diffuse = .60 + .46 * light + .10 * sky;
        var reflected = 6 + 25 * light + 12 * sky + 84 * softbox + 63 * rim + 42 * fresnel;
        int Channel(byte c) => (int)Math.Clamp(c * diffuse + reflected * (1 - .003 * c), 0, 255);
        return Color.FromArgb(Channel(color.R), Channel(color.G), Channel(color.B)).ToArgb();
    }

    private enum ReviewView { Front, Oblique, Right, Top, Studio }
    private const int TileWidth = 576, TileHeight = 362, HeaderHeight = 42, Padding = 20;

    private static ReviewPoint Project(ReviewView view, ReviewPoint p) => view switch
    {
        // Coordinates are screen right, screen down, toward camera (greater depth wins).
        ReviewView.Front => new(p.X, -p.Z, -p.Y),
        ReviewView.Right => new(p.Y, -p.Z, p.X),
        ReviewView.Top   => new(p.X, -p.Y, p.Z),
        ReviewView.Studio => new(.8 * p.X + .6 * p.Y,
            StudioSin * (.6 * p.X - .8 * p.Y) - StudioCos * p.Z, StudioCos * (.6 * p.X - .8 * p.Y) + StudioSin * p.Z),
        _ => new((p.X + p.Y) / Math.Sqrt(2), (p.X - p.Y - 2 * p.Z) / Math.Sqrt(6), (p.X - p.Y + p.Z) / Math.Sqrt(3)),
    };

    internal static byte[] RenderReviewSheet(IReadOnlyList<ReviewTriangle> scene, string unitName = "mm", string mode = "OPAQUE GEOMETRY VIEW")
    {
        if (scene.Count == 0) throw new InvalidOperationException("There is no visible geometry to preview.");
        using var sheet = new Bitmap(2 * TileWidth, 2 * (HeaderHeight + TileHeight));
        using (var g = Graphics.FromImage(sheet))
        using (var label = new Font("Segoe UI", 18, FontStyle.Bold, GraphicsUnit.Pixel))
        using (var scaleLabel = new Font("Segoe UI", 14, FontStyle.Regular, GraphicsUnit.Pixel))
        using (var ink = new SolidBrush(Color.FromArgb(46, 58, 64)))
        {
            g.Clear(Color.White);
            (ReviewView View, string Label)[] views = [(ReviewView.Front, "FRONT  /  XZ"), (ReviewView.Oblique, "OBLIQUE"),
                (ReviewView.Right, "RIGHT  /  YZ"), (ReviewView.Top, "TOP  /  XY")];
            for (var i = 0; i < views.Length; i++)
            {
                var x = i % 2 * TileWidth;
                var y = i / 2 * (HeaderHeight + TileHeight);
                using var tile = RenderView(scene, views[i].View, out var pixelsPerMm);
                g.DrawImageUnscaled(tile, x, y + HeaderHeight);
                g.DrawString(views[i].Label, label, ink, x + Padding, y + 8);
                g.DrawString(mode, scaleLabel, ink, x + 185, y + 13);
                // Views fit independently. A labeled scale bar prevents false size comparisons.
                var targetMm = 90 / pixelsPerMm;
                var unit = Math.Pow(10, Math.Floor(Math.Log10(targetMm)));
                var barMm = unit * (targetMm / unit >= 5 ? 5 : targetMm / unit >= 2 ? 2 : 1);
                var end = x + TileWidth - Padding;
                var start = end - (float)(barMm * pixelsPerMm);
                var caption = FormattableString.Invariant($"{barMm:G3} {unitName}");
                g.DrawString(caption, scaleLabel, ink, end - g.MeasureString(caption, scaleLabel).Width, y + 2);
                g.DrawLine(Pens.DimGray, start, y + 30, end, y + 30);
                g.DrawLine(Pens.DimGray, start, y + 26, start, y + 30);
                g.DrawLine(Pens.DimGray, end, y + 26, end, y + 30);
            }
            g.DrawLine(Pens.White, TileWidth, 0, TileWidth, sheet.Height);
        }
        return EncodePreview(sheet);
    }

    internal static byte[] RenderModel(IReadOnlyList<ReviewTriangle> scene)
    {
        if (scene.Count == 0) throw new InvalidOperationException("There is no visible geometry to render.");
        // Render at twice the delivered size to keep fine edges legible at card scale.
        using var image = RenderView(scene, ReviewView.Studio, out _, 2048, 1720, 154);
        using var output = new Bitmap(image.Width / 2, image.Height / 2, PixelFormat.Format24bppRgb);
        using (var g = Graphics.FromImage(output))
        {
            g.Clear(Color.White);
            g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.Half;
            g.DrawImage(image, 0, 0, output.Width, output.Height);
        }
        return EncodePreview(output);
    }

    private static byte[] EncodePreview(Bitmap sheet)
    {
        using var buffer = new MemoryStream();
        sheet.Save(buffer, ImageFormat.Png);
        if (buffer.Length > 2_475_000) throw new InvalidOperationException("Review PNG exceeds the chat image limit.");
        return buffer.ToArray();
    }

    private static Bitmap RenderView(IReadOnlyList<ReviewTriangle> scene, ReviewView view, out double pixelsPerMm,
        int width = TileWidth, int height = TileHeight, int padding = Padding)
    {
        double left = double.PositiveInfinity, right = double.NegativeInfinity, top = left, bottom = right, floor = left;
        foreach (var t in scene) { Include(t.A); Include(t.B); Include(t.C); }
        void Include(ReviewPoint vertex)
        {
            var p = Project(view, vertex);
            left = Math.Min(left, p.X); right = Math.Max(right, p.X);
            top = Math.Min(top, p.Y); bottom = Math.Max(bottom, p.Y);
            floor = Math.Min(floor, vertex.Z);
        }
        // Fit the whole assembly once per view (never zoom each part separately).
        var dx = right - left; var dy = bottom - top;
        var scale = Math.Min((width - 2 * padding) / dx, (height - 2 * padding) / dy);
        if (!double.IsFinite(scale) || scale <= 0) throw new InvalidOperationException("Invalid projected model extents.");
        pixelsPerMm = scale;
        var centerY = view == ReviewView.Studio ? height * .48 : height / 2.0;
        ReviewPoint Pixel(ReviewPoint v)
        {
            var p = Project(view, v);
            return new(((p.X - left) - dx / 2) * scale + width / 2.0, ((p.Y - top) - dy / 2) * scale + centerY, p.Z);
        }
        var pixels = new int[width * height];
        Array.Fill(pixels, Color.FromArgb(240, 243, 245).ToArgb());
        var depth = new double[pixels.Length];
        Array.Fill(depth, double.NegativeInfinity);
        var owners = new int[pixels.Length];
        foreach (var t in scene) Rasterize(Pixel(t.A), Pixel(t.B), Pixel(t.C), t, pixels, depth, owners, width);
        if (view == ReviewView.Studio)
            CompositeStudio(scene, pixels, depth, owners, width, height, scale, floor, Pixel);
        else
        {
            // A mating seam should remain legible even for two coplanar parts of identical color.
            for (var i = width; i < pixels.Length; ++i)
                if (owners[i] != 0 && ((owners[i - 1] != 0 && owners[i] != owners[i - 1]) ||
                    (owners[i - width] != 0 && owners[i] != owners[i - width])))
                    pixels[i] = (pixels[i] & 0xfefefe) >> 1;
        }
        var tile = new Bitmap(width, height, PixelFormat.Format32bppRgb);
        var bits = tile.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, tile.PixelFormat);
        try { Marshal.Copy(pixels, 0, bits.Scan0, pixels.Length); }
        finally { tile.UnlockBits(bits); }
        return tile;
    }

    private static void CompositeStudio(IReadOnlyList<ReviewTriangle> scene, int[] pixels, double[] depth, int[] owners,
        int width, int height, double scale, double floor, Func<ReviewPoint, ReviewPoint> pixel)
    {
        // At delivery resolution, project the actual mesh onto its lowest Z plane.
        // The lowest occluder dominates contact; elevated parts cast softer shadows.
        int w = width / 2, h = height / 2;
        var heights = new double[w * h];
        var shadow = new float[w * h];
        var mask = new float[w * h];
        var scratch = new float[w * h];
        void ProjectShadow(double skew)
        {
            Array.Fill(heights, double.NegativeInfinity);
            ReviewPoint Ground(ReviewPoint v)
            {
                var p = pixel(v);
                var z = (v.Z - floor) * scale * .5;
                return new(p.X * .5 + skew * z, p.Y * .5 + (StudioCos - skew * StudioSin) * z, -z);
            }
            foreach (var t in scene) Rasterize(Ground(t.A), Ground(t.B), Ground(t.C), t, null, heights, null, w);
        }
        void AddShadow(double falloff, int radius, float weight)
        {
            for (var i = 0; i < mask.Length; ++i) mask[i] = (float)Math.Exp(heights[i] / falloff);
            Soften(radius);
            for (var i = 0; i < mask.Length; ++i) shadow[i] += weight * mask[i];
        }
        void Soften(int radius, int passes = 3)
        {
            // Separable box filters approximate a Gaussian in linear time.
            for (var pass = 0; pass < passes; ++pass)
            {
                Blur(mask, scratch, w, h);
                Blur(scratch, mask, h, w);
            }
            void Blur(float[] input, float[] transpose, int cols, int rows)
            {
                for (var y = 0; y < rows; ++y)
                {
                    double sum = 0;
                    for (var x = -radius; x < cols; ++x)
                    {
                        if (x + radius < cols) sum += input[y * cols + x + radius];
                        if (x > radius) sum -= input[y * cols + x - radius - 1];
                        if (x >= 0) transpose[x * rows + y] = (float)(sum / (2 * radius + 1));
                    }
                }
            }
        }
        ProjectShadow(0);
        AddShadow(22, 4, .43f);
        AddShadow(68, 16, .24f);
        ProjectShadow(.39);
        AddShadow(240, 32, .24f);

        // Opposite slopes cancel on planes and darken recessed joints. Stagger
        // the directions of neighboring samples to avoid bands around edges.
        var samples = new (int offset, double ratio)[16, 12];
        for (var phase = 0; phase < 16; ++phase)
        for (var k = 0; k < 12; ++k)
        {
            var angle = phase * Math.PI / 16 + k * 2.4;
            var radius = 3 + .74 * k * k;
            var dx = (int)Math.Round(Math.Cos(angle) * radius);
            var dy = (int)Math.Round(Math.Sin(angle) * radius);
            samples[phase, k] = (dy * width + dx, scale / radius);
        }
        Array.Clear(mask);
        for (var y = 48; y < h - 48; ++y)
        for (var x = 48; x < w - 48; ++x)
        {
            var i = 2 * (y * width + x);
            if (owners[i] == 0) continue;
            var phase = (x * 7 + y * 3) % 16;
            double occlusion = 0;
            for (var k = 0; k < 12; ++k)
            {
                var (offset, ratio) = samples[phase, k];
                if (owners[i + offset] == 0 || owners[i - offset] == 0) continue;
                var a = (depth[i + offset] - depth[i]) * ratio;
                var b = (depth[i - offset] - depth[i]) * ratio;
                occlusion += Math.Max(0, Slope(a) + Slope(b));
                static double Slope(double z) => z / Math.Sqrt(1 + z * z) / (1 + .08 * Math.Abs(z));
            }
            mask[y * w + x] = (float)(occlusion * .038);
        }
        Soften(2, 2);
        for (var y = 0; y < height; ++y)
        for (var x = 0; x < width; ++x)
        {
            var i = y * width + x;
            var u = (double)x / width;
            var v = (double)y / height;
            if (owners[i] == 0)
            {
                var shade = shadow[y / 2 * w + x / 2];
                var white = 255 - 5 * v - 5 * (u - .35) * (u - .35);
                pixels[i] = ((int)(white - 220 * shade) << 16) | ((int)(white - 211 * shade) << 8)
                    | (int)(white - 199 * shade);
                continue;
            }
            var brightness = 1.13 - .15 * u - .11 * v - mask[y / 2 * w + x / 2];
            if ((owners[i - 1] != 0 && owners[i] != owners[i - 1]) ||
                (owners[i - width] != 0 && owners[i] != owners[i - width])) brightness *= .85;
            int Channel(int shift) => Math.Clamp((int)(.5 + brightness * ((pixels[i] >> shift) & 255)), 0, 255);
            pixels[i] = (Channel(16) << 16) | (Channel(8) << 8) | Channel(0);
        }
    }

    // Orthographic scan conversion with per-pixel depth. Average face sorting misorders long
    // overlapping faces and can hide precisely the insert / housing offsets under review.
    private static void Rasterize(ReviewPoint a, ReviewPoint b, ReviewPoint c, ReviewTriangle face, int[]? pixels, double[] depth, int[]? owners, int width)
    {
        // Keep the original vertex order for the lighting interpolation, before
        // ordering by screen Y for scan conversion. Flat faces use a constant.
        var origin = a;
        var bx = b.X - a.X; var by = b.Y - a.Y;
        var cx = c.X - a.X; var cy = c.Y - a.Y;
        var area = bx * cy - cx * by;
        var smooth = face.ArgbB != 0 && face.ArgbC != 0 && Math.Abs(area) >= 1e-7 &&
            (face.Argb != face.ArgbB || face.Argb != face.ArgbC);
        int Shade(double x, double y)
        {
            var u = (x * cy - y * cx) / area;
            var v = (y * bx - x * by) / area;
            int Channel(int shift) => Math.Clamp((int)(.5 + (1 - u - v) * ((face.Argb >> shift) & 255)
                + u * ((face.ArgbB >> shift) & 255) + v * ((face.ArgbC >> shift) & 255)), 0, 255);
            return Color.FromArgb(Channel(16), Channel(8), Channel(0)).ToArgb();
        }
        if (a.Y > b.Y) (a, b) = (b, a);
        if (b.Y > c.Y) (b, c) = (c, b);
        if (a.Y > b.Y) (a, b) = (b, a);
        static ReviewPoint Lerp(ReviewPoint p, ReviewPoint q, double f) =>
            new(p.X + (q.X - p.X) * f, p.Y + (q.Y - p.Y) * f, p.Z + (q.Z - p.Z) * f);
        void Plot(int x, int y, double z)
        {
            var index = y * width + x;
            if (z <= depth[index]) return;
            depth[index] = z;
            if (pixels == null || owners == null) return;
            pixels[index] = smooth ? Shade(x - origin.X, y - origin.Y) : face.Argb;
            owners[index] = face.Part;
        }
        if (Math.Abs(area) < 1e-7)
        {
            if (pixels == null) return;
            // A planar part viewed edge-on is a line, not an empty tile. Preserve nearest depth.
            Line(a, b); Line(b, c); Line(c, a);
            void Line(ReviewPoint p, ReviewPoint q)
            {
                var steps = Math.Max(1, (int)Math.Ceiling(Math.Max(Math.Abs(p.X - q.X), Math.Abs(p.Y - q.Y))));
                for (var i = 0; i <= steps; ++i)
                {
                    var v = Lerp(p, q, (double)i / steps);
                    Plot((int)Math.Round(v.X), (int)Math.Round(v.Y), v.Z);
                }
            }
            return;
        }
        // The shadow pass can extend outside the fitted camera rectangle.
        var height = depth.Length / width;
        for (var y = (int)Math.Clamp(Math.Ceiling(a.Y), 0, height); y < c.Y && y < height; ++y)
        {
            var p = Lerp(a, c, (y - a.Y) / (c.Y - a.Y));
            var q = y < b.Y ? Lerp(a, b, (y - a.Y) / (b.Y - a.Y)) : Lerp(b, c, (y - b.Y) / (c.Y - b.Y));
            if (q.X < p.X) (p, q) = (q, p);
            var span = q.X - p.X;
            for (var x = (int)Math.Clamp(Math.Ceiling(p.X), 0, width); x <= q.X && x < width; ++x)
                Plot(x, y, span > 0 ? p.Z + (q.Z - p.Z) * ((x - p.X) / span) : Math.Max(p.Z, q.Z));
        }
    }
}
