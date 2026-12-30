// NSIS owns installation, error prompts, rollback and restart. This plug-in
// only changes what the user sees while the install-files page is running.
#define UNICODE
#define _UNICODE
#define NOMINMAX
#include <windows.h>
#include <commctrl.h>
#include <gdiplus.h>
#include <algorithm>
#include <cwchar>
#include "api.h"

namespace {
constexpr wchar_t kClass[] = L"HarnessUpdateProgress";
constexpr wchar_t kTitle[] = L"正在更新灵感harness";
constexpr UINT kComplete = WM_APP + 19;
constexpr int kWidth = 360, kHeight = 108;
HWND owner, popup, progress;
HMODULE module;
ULONG_PTR gdiplus;
exec_flags_t* flags;
bool dark;
bool pageReady;
int percent;

bool useDarkMode() {
    wchar_t theme[8]{};
    DWORD length = GetEnvironmentVariableW(L"INSPIRATION_UPDATE_THEME", theme, ARRAYSIZE(theme));
    SetEnvironmentVariableW(L"INSPIRATION_UPDATE_THEME", nullptr);
    if (length > 0 && length < ARRAYSIZE(theme)) return wcscmp(theme, L"dark") == 0;
    DWORD light = 1, bytes = sizeof(light);
    RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                 L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &light, &bytes);
    return !light;
}

int px(HWND window, int value) {
    return MulDiv(value, GetDpiForWindow(window), 96);
}

void layout(HWND window, int x, int y) {
    SetWindowPos(window, nullptr, x, y, px(window, kWidth), px(window, kHeight),
                 SWP_NOACTIVATE | SWP_NOZORDER);
}

void drawLabel(HDC dc, RECT box, const wchar_t* value, int size, int weight, COLORREF color, UINT align) {
    HFONT font = CreateFontW(-px(popup, size), 0, 0, 0, weight, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Microsoft YaHei UI");
    auto old = SelectObject(dc, font);
    SetTextColor(dc, color);
    DrawTextW(dc, value, -1, &box, align | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX);
    SelectObject(dc, old);
    DeleteObject(font);
}

// Use one per-pixel-alpha surface for both the outline and the silhouette.
// A second, integer window region would cut through the antialiased edge.
bool paint(HWND window, HDC target = nullptr) {
    using namespace Gdiplus;
    RECT client;
    GetClientRect(window, &client);
    const int w = client.right, h = client.bottom;
    BITMAPINFO info{};
    info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    info.bmiHeader.biWidth = w;
    info.bmiHeader.biHeight = -h;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    void* pixels = nullptr;
    HDC dc = CreateCompatibleDC(target);
    if (!dc) return false;
    auto bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
    if (!bitmap) {
        DeleteDC(dc);
        return false;
    }
    auto old = SelectObject(dc, bitmap);
    const auto s = [window](int v) { return px(window, v); };
    COLORREF ink = dark ? RGB(239,239,240) : RGB(37,37,40);
    {
        Bitmap surface(w, h, w * 4, PixelFormat32bppPARGB, static_cast<BYTE*>(pixels));
        Graphics g(&surface);
        g.Clear(Color(0, 0, 0, 0));
        g.SetSmoothingMode(SmoothingModeAntiAlias);
        g.SetPixelOffsetMode(PixelOffsetModeHalf);
        auto card = [&](Color color, float inset) {
            const float d = 2.f * (s(14) - inset);
            const float right = w - inset - d, bottom = h - inset - d;
            GraphicsPath path;
            path.AddArc(inset, inset, d, d, 180.f, 90.f);
            path.AddArc(right, inset, d, d, 270.f, 90.f);
            path.AddArc(right, bottom, d, d, 0.f, 90.f);
            path.AddArc(inset, bottom, d, d, 90.f, 90.f);
            path.CloseFigure();
            SolidBrush brush(color);
            g.FillPath(&brush, &path);
        };
        card(dark ? Color(68,68,71) : Color(215,215,219), 0.f);
        card(dark ? Color(37,37,38) : Color(255,255,255), 1.f);
        g.ScaleTransform(w / static_cast<float>(kWidth), h / static_cast<float>(kHeight));
        auto bar = [&](Color color, int amount) {
            Pen pen(color, 5.f);
            pen.SetLineCap(LineCapRound, LineCapRound, DashCapRound);
            g.DrawLine(&pen, 25.f, 82.f, 25.f + (kWidth-50.f) * amount / 100.f, 82.f);
        };
        bar(dark ? Color(64,64,66) : Color(232,232,235), 100);
        if (percent > 0) bar(dark ? Color(236,236,240) : Color(56,56,62), percent);
    }
    // The caption normally only supplies a 32px icon. Select the bundled
    // higher-resolution image on high-DPI displays instead of enlarging it.
    HICON scaled = nullptr;
    LoadIconWithScaleDown(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(103), s(38), s(38), &scaled);
    HICON icon = scaled ? scaled : reinterpret_cast<HICON>(SendMessageW(owner, WM_GETICON, ICON_BIG, 0));
    if (!icon) icon = reinterpret_cast<HICON>(GetClassLongPtrW(owner, GCLP_HICON));
    if (icon) DrawIconEx(dc, s(21), s(22), icon, s(38), s(38), 0, nullptr, DI_NORMAL);
    if (scaled) DestroyIcon(scaled);
    SetBkMode(dc, TRANSPARENT);
    const int left = s(icon ? 70 : 22);
    drawLabel(dc, {left,s(17),s(285),s(42)}, kTitle, 16, FW_SEMIBOLD, ink, DT_LEFT);
    drawLabel(dc, {left,s(42),s(285),s(63)}, L"更新完成后将自动打开", 13, FW_NORMAL,
              dark ? RGB(164,164,171) : RGB(107,107,114), DT_LEFT);
    wchar_t number[8];
    swprintf_s(number, L"%d%%", percent);
    drawLabel(dc, {s(280),s(21),s(338),s(60)}, number, 16, FW_MEDIUM, ink, DT_RIGHT);
    // GDI text and icon operations do not preserve alpha. Only the inner
    // opaque rectangle needs repairing, never the rounded corner pixels.
    GdiFlush();
    const int inset = s(15);
    for (int y = inset; y < h - inset; ++y) {
        auto row = static_cast<DWORD*>(pixels) + y * w;
        for (int x = inset; x < w - inset; ++x) row[x] |= 0xff000000;
    }
    SIZE size{w, h};
    POINT origin{};
    BLENDFUNCTION blend{AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
    BOOL ok = target ? BitBlt(target, 0, 0, w, h, dc, 0, 0, SRCCOPY)
                     : UpdateLayeredWindow(window, nullptr, nullptr, &size, dc, &origin, 0, &blend, ULW_ALPHA);
    SelectObject(dc, old);
    DeleteObject(bitmap);
    DeleteDC(dc);
    return ok != FALSE;
}

// MUI's InstFiles progress bar (control 1004) counts NSIS instructions. Its
// range is not necessarily 0..100. Never complete before POSTINSTALL succeeds.
int installPercent() {
    if (!IsWindow(progress)) {
        HWND page = FindWindowExW(owner, nullptr, L"#32770", nullptr);
        progress = page ? GetDlgItem(page, 1004) : nullptr;
    }
    if (!progress) return 0;
    int low = SendMessageW(progress, PBM_GETRANGE, TRUE, 0);
    int high = SendMessageW(progress, PBM_GETRANGE, FALSE, 0);
    int pos = SendMessageW(progress, PBM_GETPOS, 0, 0);
    return high > low ? std::clamp(MulDiv(pos - low, 100, high - low), 0, 99) : 0;
}

LRESULT CALLBACK windowProc(HWND window, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
    case WM_NCHITTEST: return HTCAPTION;
    case WM_CLOSE: return 0; // Extraction cannot be cancelled safely.
    case WM_ERASEBKGND: return 1;
    case WM_DPICHANGED: {
        auto rect = reinterpret_cast<RECT*>(lp);
        layout(window, rect->left, rect->top);
        paint(window);
        return 0;
    }
    case WM_PRINTCLIENT: paint(window, reinterpret_cast<HDC>(wp)); return 0;
    case PBM_GETPOS: return percent;
    case kComplete:
        percent = 100;
        paint(window);
        return 0;
    case WM_TIMER: {
        // Tauri also uses Abort to skip wizard pages in passive mode.
        // Only an abort on the actual install page is an installation failure.
        if (pageReady && flags->abort) {
            // NSIS may wait for the user to dismiss an error before .onInstFailed.
            SetWindowRgn(owner, nullptr, TRUE);
            DestroyWindow(window);
            return 0;
        }
        if (!pageReady) return 0;
        const int next = installPercent();
        if (next > percent) {
            percent = next;
            paint(window);
        }
        return 0;
    }
    case WM_DESTROY: popup = nullptr; return 0;
    }
    return DefWindowProcW(window, msg, wp, lp);
}

UINT_PTR __cdecl cleanup(NSPIM event) {
    if (event == NSPIM_GUIUNLOAD || event == NSPIM_UNLOAD) {
        if (popup) DestroyWindow(popup);
        if (gdiplus) {
            UnregisterClassW(kClass, module);
            Gdiplus::GdiplusShutdown(gdiplus);
            gdiplus = 0;
        }
    }
    return 0;
}
} // namespace

extern "C" __declspec(dllexport) void __cdecl Show(HWND parent, int, wchar_t*, void*, extra_parameters* nsis) {
    if (!parent || IsWindow(popup)) return;
    owner = parent;
    flags = nsis->exec_flags;
    if (!module) {
        dark = useDarkMode();
        if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                reinterpret_cast<LPCWSTR>(&module), &module)) return;
        if (nsis->RegisterPluginCallback(module, cleanup) < 0) {
            module = nullptr;
            return;
        }
    }
    if (!gdiplus) {
        Gdiplus::GdiplusStartupInput input;
        if (Gdiplus::GdiplusStartup(&gdiplus, &input, nullptr) != Gdiplus::Ok) return;
    }
    WNDCLASSW wc{};
    wc.style = CS_DROPSHADOW;
    wc.hInstance = module;
    wc.lpszClassName = kClass;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.lpfnWndProc = windowProc;
    if (!RegisterClassW(&wc) && GetLastError() != ERROR_CLASS_ALREADY_EXISTS) return;
    MONITORINFO monitor{};
    monitor.cbSize = sizeof(monitor);
    if (!GetMonitorInfoW(MonitorFromWindow(parent, MONITOR_DEFAULTTONEAREST), &monitor)) return;
    const RECT& work = monitor.rcWork;
    popup = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_LAYERED, kClass, kTitle, WS_POPUP,
        work.left, work.top, 1, 1, parent, nullptr, module, nullptr);
    if (!popup) return;
    layout(popup, (work.left + work.right - px(popup, kWidth)) / 2,
                  (work.top + work.bottom - px(popup, kHeight)) / 2);
    // Leave the original dialog fully operational for progress and error handling.
    // Mask it before first paint, and only once the replacement can be shown.
    HRGN empty = CreateRectRgn(0, 0, 0, 0);
    if (!empty || !paint(popup) || !SetTimer(popup, 1, 80, nullptr) || !SetWindowRgn(owner, empty, FALSE)) {
        if (empty) DeleteObject(empty);
        DestroyWindow(popup);
        return;
    }
    ShowWindow(popup, SW_SHOWNOACTIVATE);
}

extern "C" __declspec(dllexport) void __cdecl PageReady(HWND parent, int size, wchar_t* vars, void* stack, extra_parameters* nsis) {
    pageReady = true;
    progress = nullptr;
    if (!IsWindow(popup)) {
        Show(parent, size, vars, stack, nsis);
    } else {
        // Changing wizard pages can hide an owned popup or reset its owner.
        if (HRGN empty = CreateRectRgn(0, 0, 0, 0)) {
            if (!SetWindowRgn(owner, empty, FALSE)) DeleteObject(empty);
        }
        if (!IsWindowVisible(popup)) ShowWindow(popup, SW_SHOWNOACTIVATE);
    }
}

extern "C" __declspec(dllexport) void __cdecl Complete(HWND, int, wchar_t*, void*, extra_parameters*) {
    if (popup) PostMessageW(popup, kComplete, 0, 0);
}
