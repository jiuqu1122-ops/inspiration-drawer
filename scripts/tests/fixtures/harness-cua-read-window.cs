// Non-activating, off-screen fixture. Both windows belong to this unique, test-built EXE.
// It accepts no selectors or input commands and prints only the two HWNDs it created.
using System;
using System.Drawing;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Windows.Forms;

internal sealed class C08Form : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get { var p = base.CreateParams; p.ExStyle |= 0x08000000; return p; } // WS_EX_NOACTIVATE
    }
    internal C08Form(string title) {
        Text = title;
        StartPosition = FormStartPosition.Manual;
        Location = new Point(-30000, -30000);
        ClientSize = new Size(250, 100);
        ShowInTaskbar = false;
        Controls.Add(new Button { Text = "C08 fixture button", Bounds = new Rectangle(8, 8, 200, 28) });
        Controls.Add(new TextBox { Text = "C08 synthetic value", Bounds = new Rectangle(8, 48, 200, 24) });
    }
}
internal static class Fixture {
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [STAThread] private static void Main() {
        using (var target = new C08Form("C08 fixture target"))
        using (var sibling = new C08Form("C08 fixture sibling")) {
            target.Show(); sibling.Show();
            var front = GetForegroundWindow();
            if (front == target.Handle || front == sibling.Handle) throw new InvalidOperationException("Fixture must not be foreground");
            Console.WriteLine(target.Handle.ToInt64().ToString(CultureInfo.InvariantCulture) + " " + sibling.Handle.ToInt64().ToString(CultureInfo.InvariantCulture));
            Console.Out.Flush();
            Application.Run(target);
        }
    }
}
