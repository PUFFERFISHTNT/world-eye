// screenctl —— 汐的手和眼睛（macOS）
// 主人 2026-10-26 19:22：「你自己给自己配一个操作电脑鼠标移动点击和截取看我的屏幕的功能」
//
// 只用系统框架，不装第三方东西（brew 装 cliclick 在这台机器上拉不动 GitHub）。
// 子命令：
//   windows              列桌面上看得见的窗口（owner / 标题 / 位置大小）
//   locked               屏幕是不是锁着（loginwindow 是否盖住）
//   pos                  鼠标现在在哪
//   move x y             移动
//   click x y [left|right]   单击
//   dclick x y           双击
//   drag x1 y1 x2 y2     拖拽
//   scroll dx dy         滚轮（dy 正=向上）
//   type <文字>          打一段字（走 Unicode，中文也能打）
//   key <名字> [cmd shift alt ctrl]   按键：enter/tab/esc/space/up/down/left/right/delete/<单字符>
//
// 权限：截屏要「屏幕录制」，发鼠标/键盘事件要「辅助功能」——都记在宿主 app 头上。
// 编译：swiftc -O scripts/screenctl.swift -o bin/screenctl
import Foundation
import CoreGraphics
import ApplicationServices

func num(_ s: String) -> Double { Double(s) ?? 0 }

let args = CommandLine.arguments
let requested = args.count > 1 ? args[1] : "windows"
let remote = requested.hasPrefix("remote-")
let cmd = remote ? String(requested.dropFirst(7)) : requested

func consoleUnlocked() -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    return (session[kCGSessionOnConsoleKey as String] as? Bool) == true
        && (session[kCGSessionLoginDoneKey as String] as? Bool) == true
        && (session["CGSSessionScreenIsLocked"] as? Bool) != true
}

if remote {
    let b = CGDisplayBounds(CGMainDisplayID())
    let geometry = [b.minX, b.minY, b.width, b.height].map { String(Int($0)) }.joined(separator: ",")
    var view = false
    if #available(macOS 10.15, *) { view = consoleUnlocked() && CGPreflightScreenCaptureAccess() }
    let control = view && AXIsProcessTrusted()
    if cmd == "info" {
        print("\(geometry);\(view ? 1 : 0);\(control ? 1 : 0)")
        exit(0)
    }
    guard ["click", "move", "drag", "scroll", "type", "key"].contains(cmd),
        control, ProcessInfo.processInfo.environment["WE_DESKTOP_GEOMETRY"] == geometry else { exit(4) }
}

func windowList(onScreenOnly: Bool) -> [[String: Any]] {
    let opt: CGWindowListOption = onScreenOnly ? [.optionOnScreenOnly, .excludeDesktopElements] : [.optionAll]
    return (CGWindowListCopyWindowInfo(opt, kCGNullWindowID) as? [[String: Any]]) ?? []
}

let screenH = Double(CGDisplayBounds(CGMainDisplayID()).height)

func post(_ e: CGEvent?) {
    e?.post(tap: .cghidEventTap)
}

func moveTo(_ x: Double, _ y: Double) {
    let p = CGPoint(x: x, y: y)
    let e = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)
    post(e)
    usleep(60_000)
}

func clickAt(_ x: Double, _ y: Double, _ button: CGMouseButton, count: Int) {
    let p = CGPoint(x: x, y: y)
    moveTo(x, y)
    let down: CGEventType = button == .right ? .rightMouseDown : .leftMouseDown
    let up: CGEventType = button == .right ? .rightMouseUp : .leftMouseUp
    for _ in 0..<count {
        post(CGEvent(mouseEventSource: nil, mouseType: down, mouseCursorPosition: p, mouseButton: button))
        usleep(20_000)
        post(CGEvent(mouseEventSource: nil, mouseType: up, mouseCursorPosition: p, mouseButton: button))
        usleep(60_000)
    }
}

func keyCode(_ name: String) -> CGKeyCode? {
    switch name.lowercased() {
    case "enter", "return": return 36
    case "tab": return 48
    case "space": return 49
    case "esc", "escape": return 53
    case "delete", "backspace": return 51
    case "up": return 126
    case "down": return 125
    case "left": return 123
    case "right": return 124
    case "home": return 115
    case "end": return 119
    default: return nil
    }
}

let src = CGEventSource(stateID: .hidSystemState)

switch cmd {
case "windows":
    let list = windowList(onScreenOnly: true)
    var out: [[String: Any]] = []
    for w in list {
        let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let name = (w[kCGWindowName as String] as? String) ?? ""
        let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
        let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
        out.append(["owner": owner, "name": name, "layer": layer,
                    "x": (b["X"] as? Double) ?? 0, "y": (b["Y"] as? Double) ?? 0,
                    "w": (b["Width"] as? Double) ?? 0, "h": (b["Height"] as? Double) ?? 0])
    }
    let data = try! JSONSerialization.data(withJSONObject: ["count": out.count, "windows": out], options: [])
    print(String(data: data, encoding: .utf8)!)

case "locked":
    let list = windowList(onScreenOnly: true)
    var locked = false
    for w in list {
        let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
        let h = (b["Height"] as? Double) ?? 0
        if owner == "loginwindow" && h > 200 { locked = true }
    }
    print(locked ? "locked" : "unlocked")

case "pos":
    let p = CGEvent(source: nil)?.location ?? .zero
    print("\(Int(p.x)),\(Int(p.y))")

case "move":
    moveTo(num(args[2]), num(args[3]))
    print("moved")

case "click", "dclick":
    let button: CGMouseButton = (args.count > 4 && args[4] == "right") ? .right : .left
    clickAt(num(args[2]), num(args[3]), button, count: cmd == "dclick" ? 2 : 1)
    print("clicked \(Int(num(args[2]))),\(Int(num(args[3])))")

case "drag":
    let x1 = num(args[2]), y1 = num(args[3]), x2 = num(args[4]), y2 = num(args[5])
    let start = CGPoint(x: x1, y: y1)
    moveTo(x1, y1)
    post(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left))
    usleep(80_000)
    let steps = 18
    for i in 1...steps {
        let t = Double(i) / Double(steps)
        let p = CGPoint(x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t)
        post(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left))
        usleep(18_000)
    }
    post(CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: CGPoint(x: x2, y: y2), mouseButton: .left))
    print("dragged")

case "scroll":
    let dy = Int32(num(args[3])), dx = Int32(num(args[2]))
    if let e = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) { post(e) }
    print("scrolled")

case "type":
    let text = remote ? (readLine() ?? "") : (args.count > 2 ? args[2...].joined(separator: " ") : "")
    if remote && !consoleUnlocked() { exit(4) }
    for ch in text.unicodeScalars {
        let units = Array(String(ch).utf16)
        let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true)
        down?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
        post(down)
        let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false)
        up?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
        post(up)
        usleep(8_000)
    }
    print("typed \(text.count) chars")

case "key":
    let name = args.count > 2 ? args[2] : ""
    var flags: CGEventFlags = []
    for m in args.dropFirst(3) {
        switch m.lowercased() {
        case "cmd", "command": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        default: break
        }
    }
    var code: CGKeyCode
    if let c = keyCode(name) { code = c }
    else if name.count == 1, let ch = name.lowercased().first,
            let kc = "abcdefghijklmnopqrstuvwxyz0123456789-=[];',./\\`".firstIndex(of: ch) {
        let table: [Character: CGKeyCode] = ["a":0,"s":1,"d":2,"f":3,"h":4,"g":5,"z":6,"x":7,"c":8,"v":9,"b":11,"q":12,"w":13,"e":14,"r":15,"y":16,"t":17,"1":18,"2":19,"3":20,"4":21,"6":22,"5":23,"=":24,"9":25,"7":26,"-":27,"8":28,"0":29,"]":30,"o":31,"u":32,"[":33,"i":34,"p":35,"l":37,"j":38,"'":39,"k":40,";":41,"\\":42,",":43,"/":44,"n":45,"m":46,".":47,"`":50]
        _ = kc
        code = table[ch] ?? 0
    } else { code = 0 }
    let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true)
    down?.flags = flags
    post(down)
    usleep(30_000)
    let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false)
    up?.flags = flags
    post(up)
    print("key \(name)")

default:
    print("unknown: \(cmd)")
}
