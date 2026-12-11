import Cocoa
import ApplicationServices
import Foundation

let VERSION = "0.1.0"
let DEFAULT_BUNDLE_ID = ProcessInfo.processInfo.environment["GEMINI_APP_BUNDLE_ID"] ?? "com.google.GeminiMacOS"
let DEFAULT_APP_PATH = ProcessInfo.processInfo.environment["GEMINI_APP_PATH"] ?? "/Applications/Gemini.app"

struct BridgeError: Error {
    let code: String
    let message: String
}

func emitJSON(_ object: [String: Any], exitCode: Int32 = 0) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    } else {
        print("{\"ok\":false,\"code\":\"SERIALIZE_ERROR\",\"message\":\"Failed to serialize JSON\"}")
    }
    exit(exitCode)
}

func strAttr(_ el: AXUIElement, _ attr: String) -> String {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success else { return "" }
    if let s = ref as? String { return s }
    return ""
}

func boolAttr(_ el: AXUIElement, _ attr: String) -> Bool {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success else { return false }
    if let b = ref as? Bool { return b }
    if let n = ref as? NSNumber { return n.boolValue }
    return false
}

func childrenOf(_ el: AXUIElement) -> [AXUIElement] {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &ref) == .success,
          let list = ref as? [AXUIElement] else {
        return []
    }
    return list
}

func findRunningGemini() -> NSRunningApplication? {
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: DEFAULT_BUNDLE_ID)
    if let first = apps.first { return first }
    return NSWorkspace.shared.runningApplications.first { app in
        app.localizedName == "Gemini" || app.bundleURL?.path == DEFAULT_APP_PATH
    }
}

func getWindows(_ app: NSRunningApplication) -> (windows: [AXUIElement], errorCode: Int32) {
    let appEl = AXUIElementCreateApplication(app.processIdentifier)
    var ref: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &ref)
    if err != .success {
        return ([], err.rawValue)
    }
    return (ref as? [AXUIElement] ?? [], 0)
}

func launchGeminiBackground() -> Bool {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    proc.arguments = ["-g", "-a", DEFAULT_APP_PATH]
    do {
        try proc.run()
        proc.waitUntilExit()
        return proc.terminationStatus == 0
    } catch {
        return false
    }
}

func ensureRunning(launchIfNeeded: Bool, waitSec: Double = 8.0) -> NSRunningApplication? {
    if let existing = findRunningGemini() { return existing }
    guard launchIfNeeded else { return nil }
    guard launchGeminiBackground() else { return nil }
    let deadline = Date().addingTimeInterval(waitSec)
    while Date() < deadline {
        if let app = findRunningGemini() {
            Thread.sleep(forTimeInterval: 0.6)
            return app
        }
        Thread.sleep(forTimeInterval: 0.25)
    }
    return findRunningGemini()
}

struct NodeInfo {
    let element: AXUIElement
    let role: String
    let subrole: String
    let title: String
    let desc: String
    let identifier: String
    let placeholder: String
    let value: String
    let enabled: Bool
    let depth: Int
}

func walkTree(_ root: AXUIElement, maxNodes: Int = 800, maxDepth: Int = 18) -> [NodeInfo] {
    var result: [NodeInfo] = []
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var idx = 0
    while idx < queue.count && result.count < maxNodes {
        let (el, depth) = queue[idx]
        idx += 1
        let info = NodeInfo(
            element: el,
            role: strAttr(el, kAXRoleAttribute as String),
            subrole: strAttr(el, kAXSubroleAttribute as String),
            title: strAttr(el, kAXTitleAttribute as String),
            desc: strAttr(el, kAXDescriptionAttribute as String),
            identifier: strAttr(el, kAXIdentifierAttribute as String),
            placeholder: strAttr(el, "AXPlaceholderValue"),
            value: strAttr(el, kAXValueAttribute as String),
            enabled: boolAttr(el, kAXEnabledAttribute as String),
            depth: depth
        )
        result.append(info)
        if depth < maxDepth {
            for child in childrenOf(el) {
                queue.append((child, depth + 1))
            }
        }
    }
    return result
}

func matchesAny(_ haystack: String, _ needles: [String]) -> Bool {
    let lower = haystack.lowercased()
    for n in needles {
        if lower.contains(n) { return true }
    }
    return false
}

func findComposerInput(_ nodes: [NodeInfo]) -> NodeInfo? {
    // Prefer editable AXTextArea / AXTextField with Gemini prompt cues
    let textNodes = nodes.filter { $0.role == "AXTextArea" || $0.role == "AXTextField" }
    if let best = textNodes.last(where: { node in
        let combined = "\(node.title) \(node.desc) \(node.placeholder) \(node.identifier)"
        return matchesAny(combined, ["ask", "gemini", "prompt", "message", "输入", "提问", "问"])
    }) {
        return best
    }
    // Otherwise take the last AXTextArea in the window (typically the bottom composer)
    if let lastArea = textNodes.last(where: { $0.role == "AXTextArea" }) {
        return lastArea
    }
    return textNodes.last
}

func findSendButton(_ nodes: [NodeInfo]) -> NodeInfo? {
    let buttons = nodes.filter { $0.role == "AXButton" }
    return buttons.last { node in
        let combined = "\(node.title) \(node.desc) \(node.identifier)"
        return matchesAny(combined, ["send", "submit", "发送", "提交"]) &&
               !matchesAny(combined, ["stop", "cancel", "停止", "取消"])
    }
}

func findStopButton(_ nodes: [NodeInfo]) -> NodeInfo? {
    let buttons = nodes.filter { $0.role == "AXButton" }
    return buttons.last { node in
        let combined = "\(node.title) \(node.desc) \(node.identifier)"
        return matchesAny(combined, ["stop", "cancel", "停止生成", "停止回答", "停止"])
    }
}

func findNewChatButton(_ nodes: [NodeInfo]) -> NodeInfo? {
    let buttons = nodes.filter { $0.role == "AXButton" || $0.role == "AXMenuItem" }
    return buttons.first { node in
        let combined = "\(node.title) \(node.desc) \(node.identifier)"
        return matchesAny(combined, ["new chat", "new conversation", "新对话", "新建对话", "compose"])
    }
}

func collectTranscriptText(_ nodes: [NodeInfo], excludeInput: NodeInfo?) -> String {
    var chunks: [String] = []
    for node in nodes {
        if let inp = excludeInput, CFEqual(node.element, inp.element) { continue }
        if node.role == "AXStaticText" || node.role == "AXTextArea" {
            let text = node.value.trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty && text.count >= 2 {
                chunks.append(text)
            }
        }
    }
    return chunks.joined(separator: "\n")
}

func sendReturnKey() {
    let src = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: 0x24, keyDown: true)
    let up = CGEvent(keyboardEventSource: src, virtualKey: 0x24, keyDown: false)
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
}

func sendCmdV() {
    let src = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: 0x09, keyDown: true)
    down?.flags = .maskCommand
    let up = CGEvent(keyboardEventSource: src, virtualKey: 0x09, keyDown: false)
    up?.flags = .maskCommand
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
}

func setInputText(_ input: NodeInfo, text: String, allowPasteFallback: Bool) -> (ok: Bool, method: String) {
    // Focus the composer element first
    _ = AXUIElementSetAttributeValue(input.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    let err = AXUIElementSetAttributeValue(input.element, kAXValueAttribute as CFString, text as CFTypeRef)
    if err == .success {
        let verified = strAttr(input.element, kAXValueAttribute as String)
        if !verified.isEmpty || text.isEmpty {
            return (true, "ax_value")
        }
    }

    guard allowPasteFallback else {
        return (false, "ax_value_failed:\(err.rawValue)")
    }

    // Preserve and restore clipboard when falling back to Cmd+V
    let pb = NSPasteboard.general
    let previous = pb.string(forType: .string)
    pb.clearContents()
    pb.setString(text, forType: .string)
    Thread.sleep(forTimeInterval: 0.08)
    sendCmdV()
    Thread.sleep(forTimeInterval: 0.15)
    if let prev = previous {
        pb.clearContents()
        pb.setString(prev, forType: .string)
    }
    return (true, "clipboard_paste")
}

func pressButton(_ button: NodeInfo) -> Bool {
    return AXUIElementPerformAction(button.element, kAXPressAction as CFString) == .success
}

// MARK: - Subcommands

func cmdDoctor() -> Never {
    let trusted = AXIsProcessTrusted()
    let installed = FileManager.default.fileExists(atPath: DEFAULT_APP_PATH)
    let app = findRunningGemini()
    var hints: [String] = []
    if !installed {
        hints.append("Gemini.app not found at \(DEFAULT_APP_PATH)")
    }
    if !trusted {
        hints.append("Grant Accessibility permission to this binary in System Settings -> Privacy & Security -> Accessibility")
    }
    if app == nil {
        hints.append("Gemini.app is not running; run 'gemini-app-bridge keepalive --launch' or open Gemini.app")
    }

    var windowCount = 0
    var windowTitle = ""
    var inputFound = false
    var sendFound = false
    var stopFound = false
    var axErr: Int32 = 0

    if let running = app, trusted {
        let (wins, err) = getWindows(running)
        windowCount = wins.count
        axErr = err
        if let first = wins.first {
            windowTitle = strAttr(first, kAXTitleAttribute as String)
            let nodes = walkTree(first)
            inputFound = findComposerInput(nodes) != nil
            sendFound = findSendButton(nodes) != nil
            stopFound = findStopButton(nodes) != nil
        } else if err == 0 {
            hints.append("Gemini.app has no visible window; open or unhide its main window")
        }
    }

    let ready = installed && trusted && app != nil && windowCount > 0
    emitJSON([
        "ok": true,
        "version": VERSION,
        "bundleId": DEFAULT_BUNDLE_ID,
        "appPath": DEFAULT_APP_PATH,
        "appInstalled": installed,
        "axTrusted": trusted,
        "appRunning": app != nil,
        "pid": app?.processIdentifier ?? 0,
        "windowCount": windowCount,
        "windowTitle": windowTitle,
        "inputFound": inputFound,
        "sendButtonFound": sendFound,
        "stopButtonFound": stopFound,
        "axError": axErr,
        "ready": ready,
        "hints": hints,
    ])
}

func cmdKeepalive(args: [String]) -> Never {
    let shouldLaunch = args.contains("--launch")
    let wasRunning = findRunningGemini() != nil
    let app = ensureRunning(launchIfNeeded: shouldLaunch)
    emitJSON([
        "ok": app != nil,
        "wasRunning": wasRunning,
        "launched": !wasRunning && app != nil,
        "running": app != nil,
        "pid": app?.processIdentifier ?? 0,
        "axTrusted": AXIsProcessTrusted(),
    ], exitCode: app != nil ? 0 : 1)
}

func cmdInspect(args: [String]) -> Never {
    guard AXIsProcessTrusted() else {
        emitJSON(["ok": false, "code": "AX_NOT_TRUSTED", "message": "Accessibility permission required"], exitCode: 1)
    }
    guard let app = findRunningGemini() else {
        emitJSON(["ok": false, "code": "APP_NOT_RUNNING", "message": "Gemini.app is not running"], exitCode: 1)
    }
    var maxNodes = 250
    if let i = args.firstIndex(of: "--max-nodes"), i + 1 < args.count, let v = Int(args[i + 1]) {
        maxNodes = max(10, min(v, 2000))
    }
    let (wins, err) = getWindows(app)
    guard let first = wins.first else {
        emitJSON(["ok": false, "code": "NO_WINDOW", "message": "No Gemini window found (axError=\(err))"], exitCode: 1)
    }
    let nodes = walkTree(first, maxNodes: maxNodes)
    let serialized: [[String: Any]] = nodes.map { n in
        [
            "depth": n.depth,
            "role": n.role,
            "subrole": n.subrole,
            "id": n.identifier,
            "title": String(n.title.prefix(80)),
            "desc": String(n.desc.prefix(80)),
            "placeholder": String(n.placeholder.prefix(80)),
            "value": String(n.value.prefix(100)),
            "enabled": n.enabled,
        ]
    }
    emitJSON([
        "ok": true,
        "windowCount": wins.count,
        "nodeCount": nodes.count,
        "nodes": serialized,
    ])
}

func cmdSend(args: [String]) -> Never {
    guard AXIsProcessTrusted() else {
        emitJSON(["ok": false, "code": "AX_NOT_TRUSTED", "message": "Accessibility permission required"], exitCode: 1)
    }
    let newChat = args.contains("--new-chat")
    let activate = args.contains("--activate")
    let allowPaste = !args.contains("--no-paste-fallback")

    let stdinData = FileHandle.standardInput.readDataToEndOfFile()
    let promptText = (String(data: stdinData, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !promptText.isEmpty else {
        emitJSON(["ok": false, "code": "EMPTY_PROMPT", "message": "Prompt text on stdin is empty"], exitCode: 1)
    }

    guard let app = ensureRunning(launchIfNeeded: true) else {
        emitJSON(["ok": false, "code": "APP_LAUNCH_FAILED", "message": "Could not launch Gemini.app"], exitCode: 1)
    }
    if activate {
        app.activate(options: [])
        Thread.sleep(forTimeInterval: 0.25)
    }

    let (wins, err) = getWindows(app)
    guard let win = wins.first else {
        emitJSON(["ok": false, "code": "NO_WINDOW", "message": "No Gemini window available (axError=\(err))"], exitCode: 1)
    }

    var nodes = walkTree(win)
    if newChat, let newBtn = findNewChatButton(nodes) {
        _ = pressButton(newBtn)
        Thread.sleep(forTimeInterval: 0.4)
        nodes = walkTree(win)
    }

    guard let input = findComposerInput(nodes) else {
        emitJSON(["ok": false, "code": "INPUT_NOT_FOUND", "message": "Could not locate composer input in Gemini.app"], exitCode: 1)
    }

    let baseline = collectTranscriptText(nodes, excludeInput: input)
    let writeRes = setInputText(input, text: promptText, allowPasteFallback: allowPaste)
    guard writeRes.ok else {
        emitJSON(["ok": false, "code": "INPUT_WRITE_FAILED", "message": "Failed to set prompt text (\(writeRes.method))"], exitCode: 1)
    }

    Thread.sleep(forTimeInterval: 0.15)
    nodes = walkTree(win)
    var submitMethod = "return_key"
    if let sendBtn = findSendButton(nodes), pressButton(sendBtn) {
        submitMethod = "ax_press"
    } else {
        sendReturnKey()
    }

    emitJSON([
        "ok": true,
        "pid": app.processIdentifier,
        "writeMethod": writeRes.method,
        "submitMethod": submitMethod,
        "baselineLength": baseline.count,
        "windowTitle": strAttr(win, kAXTitleAttribute as String),
    ])
}

func cmdWatch(args: [String]) -> Never {
    guard AXIsProcessTrusted() else {
        emitJSON(["ok": false, "code": "AX_NOT_TRUSTED", "message": "Accessibility permission required"], exitCode: 1)
    }
    guard let app = findRunningGemini() else {
        emitJSON(["ok": false, "code": "APP_NOT_RUNNING", "message": "Gemini.app is not running"], exitCode: 1)
    }

    var timeoutSec = 180.0
    var pollMs = 700.0
    var baselineLen = 0
    if let i = args.firstIndex(of: "--timeout"), i + 1 < args.count, let v = Double(args[i + 1]) {
        timeoutSec = max(5.0, min(v, 1800.0))
    }
    if let i = args.firstIndex(of: "--poll-ms"), i + 1 < args.count, let v = Double(args[i + 1]) {
        pollMs = max(200.0, min(v, 5000.0))
    }
    if let i = args.firstIndex(of: "--baseline-len"), i + 1 < args.count, let v = Int(args[i + 1]) {
        baselineLen = max(0, v)
    }

    let deadline = Date().addingTimeInterval(timeoutSec)
    var lastText = ""
    var stableSince = Date()
    var sawGenerating = false

    while Date() < deadline {
        let (wins, _) = getWindows(app)
        if let win = wins.first {
            let nodes = walkTree(win)
            let input = findComposerInput(nodes)
            let generating = findStopButton(nodes) != nil
            if generating { sawGenerating = true }
            let current = collectTranscriptText(nodes, excludeInput: input)
            if current != lastText {
                lastText = current
                stableSince = Date()
            }
            let delta = current.count > baselineLen ? String(current.dropFirst(baselineLen)).trimmingCharacters(in: .whitespacesAndNewlines) : ""
            if !generating && (sawGenerating || !delta.isEmpty) && Date().timeIntervalSince(stableSince) >= 2.0 {
                emitJSON([
                    "ok": true,
                    "completed": true,
                    "sawGenerating": sawGenerating,
                    "text": delta.isEmpty ? current : delta,
                ])
            }
        }
        Thread.sleep(forTimeInterval: pollMs / 1000.0)
    }

    emitJSON([
        "ok": false,
        "code": "WATCH_TIMEOUT",
        "message": "Timed out waiting for Gemini.app response after \(Int(timeoutSec))s",
        "partialText": lastText,
    ], exitCode: 1)
}

func cmdStop() -> Never {
    guard AXIsProcessTrusted() else {
        emitJSON(["ok": false, "code": "AX_NOT_TRUSTED", "message": "Accessibility permission required"], exitCode: 1)
    }
    guard let app = findRunningGemini() else {
        emitJSON(["ok": true, "stopped": false, "reason": "not_running"])
    }
    let (wins, _) = getWindows(app)
    guard let win = wins.first else {
        emitJSON(["ok": true, "stopped": false, "reason": "no_window"])
    }
    let nodes = walkTree(win)
    if let stopBtn = findStopButton(nodes), pressButton(stopBtn) {
        emitJSON(["ok": true, "stopped": true])
    }
    emitJSON(["ok": true, "stopped": false, "reason": "no_stop_button"])
}

let args = Array(CommandLine.arguments.dropFirst())
let cmd = args.first ?? "doctor"

switch cmd {
case "version", "--version", "-v":
    emitJSON(["ok": true, "version": VERSION])
case "ping":
    let app = findRunningGemini()
    emitJSON(["ok": true, "version": VERSION, "appRunning": app != nil, "pid": app?.processIdentifier ?? 0, "axTrusted": AXIsProcessTrusted()])
case "doctor":
    cmdDoctor()
case "keepalive":
    cmdKeepalive(args: Array(args.dropFirst()))
case "inspect":
    cmdInspect(args: Array(args.dropFirst()))
case "send":
    cmdSend(args: Array(args.dropFirst()))
case "watch":
    cmdWatch(args: Array(args.dropFirst()))
case "stop":
    cmdStop()
default:
    emitJSON(["ok": false, "code": "UNKNOWN_COMMAND", "message": "Unknown command: \(cmd). Use doctor|ping|keepalive|inspect|send|watch|stop|version"], exitCode: 2)
}
