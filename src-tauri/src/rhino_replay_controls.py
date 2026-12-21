# Standalone Python 3 companion. The view is restored when this dialog closes.
def _drawer_controls(doc, motion, count, draw):
    import Eto.Forms as forms
    import Eto.Drawing as drawing
    dialog = forms.Dialog()
    dialog.Title = "灵感harness · Rhino " + ("运动演示" if motion else "分步装配")
    panel = forms.DynamicLayout()
    panel.Padding = drawing.Padding(12)
    panel.Spacing = drawing.Size(6, 8)
    label = forms.Label()
    slider = forms.Slider()
    slider.MinValue = 0
    slider.MaxValue = (60 if motion else 6 * count - 1)
    slider.Width = 300
    play, restart, leave = forms.Button(), forms.Button(), forms.Button()
    play.Text, restart.Text, leave.Text = "暂停", "重播", "退出演示"
    panel.AddRow(label)
    panel.AddRow(slider)
    row = forms.DynamicLayout()
    row.Spacing = drawing.Size(6, 0)
    row.AddRow(play, restart, leave)
    panel.AddRow(row)
    dialog.Content = panel
    timer = forms.UITimer()
    timer.Interval = 1.0 / (12 if motion else 6)
    failures = []

    def playing(run):
        if run:
            play.Text = "暂停"
            timer.Start()
        else:
            timer.Stop()
            play.Text = "播放"

    def show(sender, args):
        try:
            i = slider.Value
            detail = draw(i)
            label.Text = detail
            if i == slider.MaxValue:
                playing(False)
        except Exception as error:
            failures.append(error)
            timer.Stop()
            dialog.Close()

    def advance(sender, args):
        if slider.Value < slider.MaxValue:
            slider.Value += 1
        else:
            playing(False)

    def reset(sender, args):
        slider.Value = 0
        playing(True)

    def toggle(sender, args):
        if slider.Value == slider.MaxValue:
            reset(sender, args)
        else:
            playing(play.Text == "播放")

    timer.Elapsed += advance
    slider.ValueChanged += show
    play.Click += toggle
    restart.Click += reset
    leave.Click += lambda sender, args: dialog.Close()
    try:
        label.Text = draw(0)
        timer.Start()
        dialog.ShowModal(Rhino.UI.RhinoEtoApp.MainWindowForDocument(doc))
    finally:
        timer.Stop()
        timer.Dispose()
        dialog.Dispose()
    if failures:
        raise failures[0]


def _drawer_open_player(model_key, motion):
    import scriptcontext as sc
    result = _drawer_replay(sc.doc, motion, model_key)
    if not result["frames"] or result["animated"] != motion or not result["restored"]:
        raise RuntimeError("无法核实演示或恢复视图。请检查原始模型、零件可见性和视口。")
