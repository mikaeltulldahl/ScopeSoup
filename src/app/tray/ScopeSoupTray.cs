// Scope Soup's tray icon (decision 174, src/app/tray.ts). The app starts it with itself and ends it when it quits; it also
// ends when the app's process is gone. It talks only to the app on 127.0.0.1, with the app's own requests:
//
//   ScopeSoupTray.exe <app address> <icon file> <app process id>
//
// Menu: Open Scope Soup (also a double-click; the app opens its window), Run on startup (a checkbox), Quit Scope Soup.
// Compiled on the app's first start with the C# compiler of .NET Framework 4.x, which is part of Windows: no admin, nothing to install.
using System;
using System.Diagnostics;
using System.Drawing;
using System.Net;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        if (args.Length < 3) return;
        string url = args[0].TrimEnd('/');
        // One tray per app address. An app started again right after its end finds the old tray still there for up to 3 seconds:
        // this one waits for it to go (a crashed one leaves the mutex abandoned, which is ours then) rather than leave no tray.
        using (var mutex = new Mutex(false, "Local\\ScopeSoupTray-" + new Uri(url).Port))
        {
            bool owned;
            try { owned = mutex.WaitOne(10000); } catch (AbandonedMutexException) { owned = true; }
            if (!owned) return;
            try
            {
                Application.EnableVisualStyles();
                using (var tray = new Tray(url, args[1], int.Parse(args[2]))) Application.Run();
            }
            finally { mutex.ReleaseMutex(); }
        }
    }
}

/** A web client that gives up after 5 seconds: the app answers at once, or it is not there. */
sealed class ShortClient : WebClient
{
    protected override WebRequest GetWebRequest(Uri address)
    {
        var request = base.GetWebRequest(address);
        request.Timeout = 5000;
        return request;
    }
}

sealed class Tray : IDisposable
{
    readonly SynchronizationContext ui;
    readonly string url;
    readonly int appPid;
    readonly NotifyIcon icon = new NotifyIcon();
    readonly ToolStripMenuItem startup = new ToolStripMenuItem("Run on startup") { CheckOnClick = false };
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 3000 };

    public Tray(string url, string iconFile, int appPid)
    {
        this.url = url;
        this.appPid = appPid;
        var menu = new ContextMenuStrip();
        var open = new ToolStripMenuItem("Open Scope Soup");
        open.Font = new Font(open.Font, FontStyle.Bold);
        open.Click += (s, e) => Open();
        startup.Click += (s, e) => SetStartup(!startup.Checked);
        var quit = new ToolStripMenuItem("Quit Scope Soup");
        quit.Click += (s, e) => Quit();
        menu.Items.Add(open);
        menu.Items.Add(startup);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(quit);
        menu.Opening += (s, e) => ReadStartup();
        // The menu is a control, so this thread has its context now: the app's answers come back to it.
        ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
        try { icon.Icon = new Icon(iconFile); } catch (Exception) { icon.Icon = SystemIcons.Application; }
        icon.Text = "Scope Soup";
        icon.ContextMenuStrip = menu;
        icon.DoubleClick += (s, e) => Open();
        icon.Visible = true;
        // Gone with the app: the app ends the tray when it quits, and this covers an app that ended any other way.
        timer.Tick += (s, e) => { if (!AppRuns()) Application.Exit(); };
        timer.Start();
    }

    bool AppRuns()
    {
        try { return !Process.GetProcessById(appPid).HasExited; } catch (Exception) { return false; }
    }

    // The app opens its window: the installed app's when Scope Soup is installed as one, else a browser tab.
    void Open()
    {
        Off(() => Call("POST", "/app/api/show", "{}"), (_, failure) =>
        {
            if (failure != null) try { Process.Start(new ProcessStartInfo(url + "/") { UseShellExecute = true }); } catch (Exception) { }
        });
    }

    string Call(string method, string path, string body)
    {
        using (var client = new ShortClient())
        {
            client.Encoding = Encoding.UTF8;
            client.Headers[HttpRequestHeader.ContentType] = "application/json";
            return method == "GET" ? client.DownloadString(url + path) : client.UploadString(url + path, method, body);
        }
    }

    /** Runs `work` off the menu's thread, then `done` on it with what came back, or with the failure. */
    void Off(Func<string> work, Action<string, Exception> done)
    {
        ThreadPool.QueueUserWorkItem(_ =>
        {
            string answer = null;
            Exception failure = null;
            try { answer = work(); } catch (Exception error) { failure = error; }
            ui.Post(__ => { try { done(answer, failure); } catch (Exception) { } }, null);
        });
    }

    void ReadStartup()
    {
        // Only Run on startup's own state (`/app/api/startup`): the status also holds the tray's switch, whose "on" is not this.
        Off(() => Call("GET", "/app/api/startup", null), (status, failure) =>
        {
            startup.Enabled = failure == null && status.Contains("\"available\":true");
            startup.Checked = failure == null && status.Contains("\"on\":true");
        });
    }

    void SetStartup(bool on)
    {
        startup.Enabled = false;
        Off(() => Call("POST", "/app/api/startup", on ? "{\"on\":true}" : "{\"on\":false}"), (answer, failure) =>
        {
            startup.Enabled = true;
            if (failure == null) startup.Checked = on;
            else MessageBox.Show("Scope Soup could not change Run on startup: " + failure.Message, "Scope Soup");
        });
    }

    void Quit()
    {
        Off(() => Call("POST", "/app/api/quit", "{}"), (_, failure) => { });
    }

    public void Dispose()
    {
        timer.Dispose();
        icon.Visible = false;
        icon.Dispose();
    }
}
