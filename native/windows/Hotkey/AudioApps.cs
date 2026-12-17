using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using NAudio.CoreAudioApi;
using NAudio.CoreAudioApi.Interfaces;

internal static class AudioApps
{
    delegate bool EnumWindowsProc(nint window,nint parameter);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback,nint parameter);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(nint window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(nint window,out uint pid);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowTextW(nint window,StringBuilder text,int length);
    sealed class AppState
    {
        public string bundleId {get;set;}="";
        public string name {get;set;}="";
        public bool input {get;set;}
        public bool output {get;set;}
        public List<string> titles {get;set;}=[];
        // Processes that own the app's active speaker sessions (process loopback targets these), its
        // microphone sessions, and the loudest speaker session's peak level (0-1, two decimals).
        public List<uint> pids {get;set;}=[];
        public List<uint> inputPids {get;set;}=[];
        public double peak {get;set;}
    }
    static string? ProcessName(uint pid)
    {
        try {using var process=Process.GetProcessById(checked((int)pid));return process.ProcessName.ToLowerInvariant();}
        catch {return null;}
    }

    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
    struct ProcessEntry32
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public nint th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)] public string szExeFile;
    }
    const uint TH32CS_SNAPPROCESS=0x00000002;
    [DllImport("kernel32.dll",SetLastError=true)] static extern nint CreateToolhelp32Snapshot(uint flags,uint processId);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool Process32FirstW(nint snapshot,ref ProcessEntry32 entry);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool Process32NextW(nint snapshot,ref ProcessEntry32 entry);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool CloseHandle(nint handle);

    // Helper processes whose audio belongs to the app that started them: new Teams plays and records
    // through msedgewebview2 and ms-teams_modulehost, so their sessions are reported as ms-teams.
    static readonly HashSet<string> Hosted=["msedgewebview2","ms-teams_modulehost"];
    static readonly HashSet<string> Owners=["ms-teams","teams","zoom"];

    // Every process's parent and lower-case name (without .exe), from one Toolhelp snapshot.
    static Dictionary<uint,(uint parent,string name)> ProcessTree()
    {
        var tree=new Dictionary<uint,(uint parent,string name)>();
        var snapshot=CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS,0);
        if(snapshot==-1||snapshot==0)return tree;
        try {
            var entry=new ProcessEntry32{dwSize=(uint)Marshal.SizeOf<ProcessEntry32>()};
            if(!Process32FirstW(snapshot,ref entry))return tree;
            do {
                var name=entry.szExeFile??"";
                if(name.EndsWith(".exe",StringComparison.OrdinalIgnoreCase))name=name[..^4];
                tree[entry.th32ProcessID]=(entry.th32ParentProcessID,name.ToLowerInvariant());
            } while(Process32NextW(snapshot,ref entry));
        } finally {CloseHandle(snapshot);}
        return tree;
    }

    // The meeting app a hosted helper belongs to, walking up its parents; otherwise its own name.
    static string OwnerName(uint pid,string name,ref Dictionary<uint,(uint parent,string name)>? tree)
    {
        if(!Hosted.Contains(name))return name;
        tree??=ProcessTree();
        var seen=new HashSet<uint>{pid};
        var current=pid;
        for(int depth=0;depth<8&&tree.TryGetValue(current,out var node);depth++)
        {
            var parent=node.parent;
            if(parent==0||!seen.Add(parent)||!tree.TryGetValue(parent,out var parentNode))break;
            if(Owners.Contains(parentNode.name))return parentNode.name;
            current=parent;
        }
        return name;
    }
    static List<AppState> Snapshot()
    {
        var apps=new Dictionary<string,AppState>();
        Dictionary<uint,(uint parent,string name)>? tree=null;
        using var devices=new MMDeviceEnumerator();
        foreach(var flow in new[]{DataFlow.Capture,DataFlow.Render})
        foreach(var device in devices.EnumerateAudioEndPoints(flow,DeviceState.Active))
        using(device)
        {
            try {
                var sessions=device.AudioSessionManager.Sessions;
                for(int index=0;index<sessions.Count;index++)
                {
                    using var session=sessions[index];
                    if(session.State!=AudioSessionState.AudioSessionStateActive)continue;
                    var pid=session.GetProcessID;
                    var name=ProcessName(pid);
                    if(name==null)continue;
                    name=OwnerName(pid,name,ref tree);
                    if(!apps.TryGetValue(name,out var app))apps[name]=app=new AppState{bundleId="windows:"+name,name=name};
                    if(flow==DataFlow.Capture){app.input=true;if(!app.inputPids.Contains(pid))app.inputPids.Add(pid);}
                    else {
                        app.output=true;
                        if(!app.pids.Contains(pid))app.pids.Add(pid);
                        try {app.peak=Math.Max(app.peak,Math.Round(session.AudioMeterInformation.MasterPeakValue,2));} catch {}
                    }
                }
            } catch(Exception error){Console.Error.WriteLine("Audio endpoint unavailable: "+error.Message);}
        }
        EnumWindows((window,_)=>{
            if(!IsWindowVisible(window))return true;
            GetWindowThreadProcessId(window,out var pid);
            var name=ProcessName(pid);
            if(name==null||!apps.TryGetValue(name,out var app))return true;
            var title=new StringBuilder(1024);GetWindowTextW(window,title,title.Capacity);
            if(title.Length>0&&!app.titles.Contains(title.ToString()))app.titles.Add(title.ToString());
            return true;
        },0);
        foreach(var app in apps.Values){app.pids.Sort();app.inputPids.Sort();}
        return apps.Values.OrderBy(app=>app.bundleId).ToList();
    }
    public static void Run(bool once=false)
    {
        Console.OutputEncoding=new UTF8Encoding(false);
        string? previous=null;
        do {
            var apps=Snapshot();
            var json=JsonSerializer.Serialize(apps);
            if(json!=previous){Console.WriteLine("{\"type\":\"audio-apps\",\"apps\":"+json+"}");Console.Out.Flush();previous=json;}
            if(once)return;
            Thread.Sleep(500);
        } while(true);
    }
}
