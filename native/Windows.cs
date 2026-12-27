// Windows-only, one request per process. No network, arbitrary commands or elevation.
// UI Automation providers can hang. The parent assigns a deadline to each process.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using Forms = System.Windows.Forms;

public class Position { public int x, y; }
public class Box : Position { public int width, height; }
public class Binding {
  public string hwnd, birth, stamp, app, state;
  public int pid;
  public Box rect, client;
}
public class Target { public string id, text; }
public class Request {
  public string op, state, text, snapshot;
  public Binding binding;
  public int selfPid, x, y, width, height;
  public uint sequence;
  public Target[] items;
  public Position from, to;
}
public class Item {
  public string id, label, role, parent;
  public Box rect;
  public bool editable, selectable;
  [ScriptIgnore] public AutomationElement element;
}
class Refusal : Exception { public Refusal(string code) : base(code) {} }

class Windows {
  struct Rect { public int left, top, right, bottom; }
  struct Point { public int x, y; }
  struct LastInput { public uint size, tick; }
  struct Mouse { public int x, y; public uint data, flags, time; public UIntPtr info; }
  struct Input { public uint type; public Mouse mouse; }
  delegate bool EnumCallback(IntPtr h, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumCallback fn, IntPtr p);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, int type);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect r);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref Point p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int count);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int count);
  [DllImport("user32.dll", SetLastError = true)] static extern bool GetWindowDisplayAffinity(IntPtr h, out uint affinity);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attribute, out int value, int size);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int state);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput last);
  [DllImport("user32.dll")] static extern uint SendInput(uint n, Input[] inputs, int size);
  [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int type, out int value, int size, out int length);
  static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength=262144, RecursionLimit=20 };
  static volatile bool cancelled;
  static int completed;
  static bool attempted;
  static readonly int session = Process.GetCurrentProcess().SessionId;
  static readonly SecurityIdentifier user = WindowsIdentity.GetCurrent().User;
  static void Require(bool value, string reason) { if (!value) throw new Refusal(reason); }
  static string Hash(string text) {
    using (var sha=SHA256.Create()) return Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(text)));
  }
  static bool SameUser(Process p) {
    if(p.SessionId!=session) return false;
    // PROCESS_QUERY_LIMITED_INFORMATION and TOKEN_QUERY suffice to inspect the owner.
    IntPtr process=OpenProcess(0x1000,false,p.Id),token;
    if(process==IntPtr.Zero) return false;
    try { if(!OpenProcessToken(process,8,out token)) return false; }
    finally { CloseHandle(process); }
    try {
      int elevated, size, uiAccess;
      if (!GetTokenInformation(token, 20, out elevated, 4, out size) || elevated!=0 ||
          !GetTokenInformation(token, 26, out uiAccess, 4, out size) || uiAccess!=0) return false;
      using (var identity=new WindowsIdentity(token)) return user!=null && user.Equals(identity.User);
    } finally { CloseHandle(token); }
  }
  static bool Visible(IntPtr h) {
    uint affinity;
    int cloaked;
    if (h==IntPtr.Zero || GetAncestor(h,2)!=h || !IsWindowVisible(h) || !IsWindowEnabled(h) ||
        DwmGetWindowAttribute(h,14,out cloaked,4)!=0 || cloaked!=0) return false;
    if (GetWindowDisplayAffinity(h,out affinity)) return affinity==0;
    // GetWindowDisplayAffinity can be unavailable on an ordinary non-layered window.
    int error=Marshal.GetLastWin32Error();
    return (error==0 || error==87) && (GetWindowLong(h,-20) & 0x80000)==0;
  }
  static Binding Describe(IntPtr h, int self) {
    Require(Visible(h),"restricted");
    int pid;
    Require(GetWindowThreadProcessId(h,out pid)!=0 && pid!=self && pid>0,"restricted");
    var title=new StringBuilder(512);
    var cls=new StringBuilder(128);
    GetWindowText(h,title,512); GetClassName(h,cls,128);
    string name=cls.ToString();
    Require(name.Length>0 && name!="Shell_TrayWnd" && name!="Progman" && name!="WorkerW" && name!="Credential Dialog Xaml Host","restricted");
    Rect rect,client;
    var origin=new Point();
    Require(GetWindowRect(h,out rect) && rect.right>rect.left && rect.bottom>rect.top,"stale");
    Require(GetClientRect(h,out client) && ClientToScreen(h,ref origin),"stale");
    using (var p=Process.GetProcessById(pid)) {
      Require(SameUser(p) && !String.Equals(p.ProcessName,"CredentialUIBroker",StringComparison.OrdinalIgnoreCase),"restricted");
      return new Binding {
        hwnd=h.ToInt64().ToString(), pid=pid, app=p.ProcessName, birth=p.StartTime.ToUniversalTime().Ticks.ToString(),
        stamp=Hash(name+"\n"+title), state=IsIconic(h)?"minimized":IsZoomed(h)?"maximized":"normal",
        rect=new Box {x=rect.left,y=rect.top,width=rect.right-rect.left,height=rect.bottom-rect.top},
        client=new Box {x=origin.x,y=origin.y,width=client.right,height=client.bottom}
      };
    }
  }
  static bool SameRect(Box a, Box b) {
    return a!=null && b!=null && a.x==b.x && a.y==b.y && a.width==b.width && a.height==b.height;
  }
  static IntPtr Check(Request q,bool active) {
    Require(!cancelled,"cancelled");
    Binding b=q.binding;
    var h=new IntPtr(Int64.Parse(b.hwnd));
    Binding live=Describe(h,q.selfPid);
    Require(live.pid==b.pid && live.birth==b.birth && live.stamp==b.stamp && SameRect(live.rect,b.rect) &&
      SameRect(live.client,b.client) && live.state==b.state,"stale");
    Require(!active || (!IsIconic(h) && GetForegroundWindow()==h),"focus_changed");
    return h;
  }
  static uint IdleMarker() {
    var last=new LastInput { size=(uint)Marshal.SizeOf(typeof(LastInput)) };
    Require(GetLastInputInfo(ref last),"input_unknown"); return last.tick;
  }
  static void Unchanged(uint marker) {
    Require(!cancelled && marker==IdleMarker(),"interrupted");
  }
  static bool Safe(AutomationElement e,int pid) {
    return e!=null && e.Current.ProcessId==pid && !e.Current.IsPassword;
  }
  static void CheckField(int pid) {
    var e=AutomationElement.FocusedElement;
    Require(e==null || Safe(e,pid),"protected_field");
  }
  static object ChangeWindow(Request q) {
    uint marker=IdleMarker();
    bool focus=q.op=="window_focus";
    IntPtr h=Check(q,!focus && q.op!="window_state");
    var before=q.binding.rect;
    string wanted=q.state;
    if (focus) {
      Require(!IsIconic(h),"restore_first");
      Unchanged(marker);
      attempted=true;
      Require(GetForegroundWindow()==h || SetForegroundWindow(h),"focus_denied");
    } else if (q.op=="window_state") {
      Require(wanted=="minimize" || wanted=="maximize" || wanted=="restore","invalid");
      Unchanged(marker);
      attempted=true;
      Require(ShowWindowAsync(h,wanted=="minimize"?6:wanted=="maximize"?3:9),"not_applied");
    } else {
      Require(q.binding.state=="normal","restore_first");
      bool move=q.op=="window_move";
      var dest=new System.Drawing.Rectangle(move?q.x:before.x,move?q.y:before.y,
        move?before.width:q.width,move?before.height:q.height);
      bool fits=false;
      foreach(var monitor in Forms.Screen.AllScreens)
        if(monitor.WorkingArea.Contains(dest)) {fits=true;break;}
      Require(fits && dest.Width>=100 && dest.Height>=70,"outside_desktop");
      Unchanged(marker);
      attempted=true;
      Require(SetWindowPos(h,IntPtr.Zero,dest.X,dest.Y,dest.Width,dest.Height,0x4000|0x10|4u|(move?1u:2u)),"not_applied");
    }
    for(int i=0;i<12 && !cancelled;i++) {
      Thread.Sleep(30);
      Binding a=Describe(h,q.selfPid);
      Require(a.pid==q.binding.pid && a.birth==q.binding.birth,"stale");
      bool verified=focus ? GetForegroundWindow()==h :
        q.op=="window_move" ? a.rect.x==q.x && a.rect.y==q.y :
        q.op=="window_resize" ? a.rect.width==q.width && a.rect.height==q.height :
        wanted=="restore" ? !IsIconic(h) && (q.binding.state=="minimized" || a.state=="normal") :
        a.state==wanted+"d";
      if (verified) return new { state="verified", window=a };
    }
    throw new Refusal("unverified");
  }

  sealed class Tree {
    public readonly List<Item> controls=new List<Item>();
    public bool truncated;
    readonly TreeWalker walker=TreeWalker.ControlViewWalker;
    readonly Stopwatch timer=Stopwatch.StartNew();
    readonly Binding binding;
    int remaining=440;
    public Tree(Request q) {
      binding=q.binding;
      var root=AutomationElement.FromHandle(Check(q,true));
      Require(Safe(root,binding.pid),"protected_field");
      Walk(root,null,0);
      Check(q,true);
    }
    bool Limit() {
      return cancelled || remaining<=0 || controls.Count>=100 || timer.ElapsedMilliseconds>3000;
    }
    void Walk(AutomationElement parent,string parentId,int depth) {
      if(depth>20 || Limit()) { truncated=true; return; }
      for(var e=walker.GetFirstChild(parent); e!=null; e=walker.GetNextSibling(e)) {
        if(Limit()) { truncated=true; return; }
        remaining--;
        if(!Safe(e,binding.pid) || e.Current.IsOffscreen || !e.Current.IsEnabled) continue;
        var area=e.Current.BoundingRectangle;
        string next=parentId;
        if(!area.IsEmpty && area.Width>0 && area.Height>0 && area.Width<65536 && area.Height<65536 &&
          area.Left<binding.client.x+binding.client.width && area.Top<binding.client.y+binding.client.height &&
          area.Right>binding.client.x && area.Bottom>binding.client.y) {
          var type=e.Current.ControlType;
          string role=type.ProgrammaticName.Replace("ControlType.","");
          bool edit=type==ControlType.Edit;
          string label="";
          if(edit) {
            var owner=e.Current.LabeledBy;
            if(Safe(owner,binding.pid)) label=owner.Current.Name;
          } else if(type!=ControlType.Document && type!=ControlType.Pane && type!=ControlType.Text) label=e.Current.Name;
          object p; bool canEdit=false, canSelect=false;
          string state="";
          if(edit && Object.Equals(e.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty,true),false) &&
              e.TryGetCurrentPattern(ValuePattern.Pattern,out p)) {
            var value=(ValuePattern)p;
            canEdit=!value.Current.IsReadOnly;
            if(canEdit) state=Hash(value.Current.Value ?? "");
          }
          if(e.TryGetCurrentPattern(SelectionItemPattern.Pattern,out p)) {
            var c=((SelectionItemPattern)p).Current.SelectionContainer;
            canSelect=Safe(c,binding.pid) && c.TryGetCurrentPattern(SelectionPattern.Pattern,out p) &&
              ((SelectionPattern)p).Current.CanSelectMultiple;
          }
          int[] runtime=e.GetRuntimeId();
          if(runtime!=null && runtime.Length>0 && (canEdit || canSelect || !String.IsNullOrWhiteSpace(label))) {
            var box=new Box { x=(int)area.Left-binding.client.x,y=(int)area.Top-binding.client.y,width=(int)area.Width,height=(int)area.Height };
            var id=Hash(Json.Serialize(new object[] { runtime,role,box,label,e.Current.AutomationId,state }));
            if(label==null)label="";
            controls.Add(new Item { id=id, role=role, parent=parentId, rect=box, editable=canEdit, selectable=canSelect,
              label=label.Substring(0,Math.Min(label.Length,100)),element=e });
            next=id;
          }
        }
        Walk(e,next,depth+1);
      }
    }
    public Item Find(string id) {
      Item found=null;
      foreach(var value in controls) if(value.id==id) {Require(found==null,"ambiguous");found=value;}
      Require(found!=null,"stale"); return found;
    }
    public string Snapshot() {
      var ids=new StringBuilder();
      foreach(var i in controls) ids.Append(i.id).Append('\n');
      return Hash(ids.ToString());
    }
  }
  static object Batch(Request q) {
    uint marker=IdleMarker();
    Require(q.items!=null && q.items.Length>=1 && q.items.Length<=12,"invalid");
    bool edit=q.op=="multi_edit";
    var initial=new Tree(q);
    var seen=new HashSet<string>();
    AutomationElement container=null;
    foreach(var t in q.items) {
      var i=initial.Find(t.id);
      Require(seen.Add(t.id) && (edit ? i.editable : i.selectable),"unsupported_control");
      if(edit) {
        Require(t.text!=null && t.text.Length<=512 && t.text.IndexOfAny(new char[]{'\n','\r','\0'})<0,"invalid");
      } else {
        var group=((SelectionItemPattern)i.element.GetCurrentPattern(SelectionItemPattern.Pattern)).Current.SelectionContainer;
        Require(container==null || Automation.Compare(container,group),"different_lists"); container=group;
      }
    }
    foreach(var t in q.items) {
      var item=new Tree(q).Find(t.id);
      CheckField(q.binding.pid);
      Require(Safe(item.element,q.binding.pid) && (edit ? item.editable : item.selectable),"stale");
      if(edit) {
        var p=(ValuePattern)item.element.GetCurrentPattern(ValuePattern.Pattern);
        Check(q,true); Unchanged(marker); attempted=true;
        p.SetValue(t.text);
        Require(p.Current.Value==t.text,"unverified");
      } else {
        var p=(SelectionItemPattern)item.element.GetCurrentPattern(SelectionItemPattern.Pattern);
        Require(Automation.Compare(p.Current.SelectionContainer,container),"stale");
        if(!p.Current.IsSelected) {Check(q,true); Unchanged(marker); attempted=true; p.AddToSelection();}
        Require(p.Current.IsSelected,"unverified");
      }
      completed++;
    }
    Check(q,true);
    return new {state="verified",completed=completed};
  }

  static void SendButton(uint flags) {
    var i=new Input { mouse=new Mouse { flags=flags } };
    Require(SendInput(1,new Input[]{i},Marshal.SizeOf(typeof(Input)))==1,"input_blocked");
  }
  static Point GetPoint(Binding binding,Position position) {
    var box=binding.client;
    Require(position!=null && position.x>=0 && position.x<box.width && position.y>=0 && position.y<box.height,"outside_window");
    return new Point { x=box.x+position.x,y=box.y+position.y };
  }
  static void CheckPoint(Point p, IntPtr h,int pid) {
    Require(GetAncestor(WindowFromPoint(p),2)==h,"obstructed");
    var e=AutomationElement.FromPoint(new System.Windows.Point(p.x,p.y));
    Require(Safe(e,pid),"protected_field");
  }
  static void DragCheck(IntPtr h,Binding b,Point next) {
    // Avoid potentially blocking UI Automation calls while the button is held.
    int pid;
    IntPtr child=WindowFromPoint(next);
    Rect rect;
    var origin=new Point();
    Require(GetForegroundWindow()==h && GetAncestor(child,2)==h && GetWindowThreadProcessId(child,out pid)!=0 &&
      pid==b.pid && IsWindowEnabled(h) && GetClientRect(h,out rect) && ClientToScreen(h,ref origin) &&
      origin.x==b.client.x && origin.y==b.client.y && rect.right==b.client.width && rect.bottom==b.client.height,
      "interrupted");
  }
  static object Drag(Request q) {
    uint marker=IdleMarker();
    IntPtr h=Check(q,true);
    Point a=GetPoint(q.binding,q.from),b=GetPoint(q.binding,q.to);
    Require(new Tree(q).Snapshot()==q.snapshot,"stale");
    var points=new Point[21];
    for(int i=0;i<points.Length;i++) {
      points[i]=new Point { x=a.x+(b.x-a.x)*i/20,y=a.y+(b.y-a.y)*i/20 };
      CheckPoint(points[i],h,q.binding.pid);
      Unchanged(marker);
    }
    CheckField(q.binding.pid);
    foreach (var key in new int[]{1,2,4,16,17,18,27,91,92}) Require(GetAsyncKeyState(key)>=0,"interrupted");
    Check(q,true);Unchanged(marker);attempted=true;
    Require(SetCursorPos(a.x,a.y),"cursor_blocked");
    bool down=false;
    try {
      marker=IdleMarker();
      Point prev=a;
      for(int i=0;i<points.Length;i++) {
        Thread.Sleep(14);
        Point cursor;
        Require(GetCursorPos(out cursor) && cursor.x==prev.x && cursor.y==prev.y && GetAsyncKeyState(27)>=0,"interrupted");
        Point next=points[i];
        if(i==0) {CheckPoint(next,h,q.binding.pid); Check(q,true);}
        DragCheck(h,q.binding,next); Unchanged(marker);
        if(!down) { SendButton(2);down=true; }
        else Require(SetCursorPos(next.x,next.y),"cursor_blocked");
        marker=IdleMarker();prev=next;
      }
    } finally {if(down) SendButton(4);}
    return new {state="unknown",inputSent=true};
  }
  static object Clipboard(Request q) {
    uint marker=IdleMarker();
    Check(q,true);
    CheckField(q.binding.pid);
    Require(GetClipboardSequenceNumber()==q.sequence && q.sequence!=0,"clipboard_changed");
    if(q.op=="read") {
      Require(Forms.Clipboard.ContainsText(Forms.TextDataFormat.UnicodeText),"text_only");
      string value=Forms.Clipboard.GetText(Forms.TextDataFormat.UnicodeText);
      Require(value.Length<=2000 && GetClipboardSequenceNumber()==q.sequence,"clipboard_changed");
      Check(q,true);
      return new { state="verified", text=value };
    }
    Require(!String.IsNullOrEmpty(q.text) && q.text.Length<=2000,"invalid");
    Check(q,true); Unchanged(marker);
    Require(GetClipboardSequenceNumber()==q.sequence,"clipboard_changed");
    attempted=true;
    Forms.Clipboard.SetText(q.text,Forms.TextDataFormat.UnicodeText);
    Require(Forms.Clipboard.GetText(Forms.TextDataFormat.UnicodeText)==q.text,"unverified");
    return new {state="verified"};
  }
  static object Run(Request q) {
    if(q.op=="self_test") {
      // Never consult the live desktop in the compile/transport smoke test.
      return new { state="ready", bitness=IntPtr.Size*8, mouseSize=Marshal.SizeOf(typeof(Input)),echo=q.text };
    }
    Require(session>0,"noninteractive");
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    if(q.op=="foreground") {
      var h=GetForegroundWindow();
      var b=Describe(h,q.selfPid);
      CheckField(b.pid);
      Require(!IsIconic(h) && GetForegroundWindow()==h,"focus_changed");
      return b;
    }
    if(q.op=="list") {
      var windows=new List<Binding>();
      EnumWindows(delegate(IntPtr win,IntPtr p) {
        try { windows.Add(Describe(win,q.selfPid)); } catch(Exception) {}
        return !cancelled && windows.Count<64;
      },IntPtr.Zero);
      return new { windows=windows };
    }
    switch(q.op) {
      case "window_focus": case "window_move": case "window_resize": case "window_state": return ChangeWindow(q);
      case "tree": var t=new Tree(q); return new {controls=t.controls,truncated=t.truncated,snapshot=t.Snapshot()};
      case "multi_edit":case "multi_select": return Batch(q);
      case "drag": return Drag(q);
      case "clipboard_sequence": Check(q,true);return new {sequence=GetClipboardSequenceNumber()};
      case "read":case "write": return Clipboard(q);
      default: throw new Refusal("unknown_method");
    }
  }
  [STAThread]
  static void Main() {
    Console.InputEncoding=new UTF8Encoding(false);
    Console.OutputEncoding=new UTF8Encoding(false);
    try {
      Request q=Json.Deserialize<Request>(Console.ReadLine());
      // Parent sends another line on cancellation or closes stdin if it exits.
      var listener=new Thread(delegate(){ try {Console.ReadLine();}catch(Exception){} cancelled=true; });
      listener.IsBackground=true;listener.Start();
      Console.WriteLine(Json.Serialize(new {ok=true,result=Run(q)}));
    } catch(Exception e) {
      Console.WriteLine(Json.Serialize(new {ok=false,reason=e is Refusal ? e.Message : "windows_unavailable",completed=completed,attempted=attempted}));
    }
  }
}
