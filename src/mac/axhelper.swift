// axhelper: reads and drives a desktop app through the macOS Accessibility API.
//
// Node (src/mac/macos.js) compiles this file once with `swiftc` (part of Apple's
// command line tools) into build/axhelper and calls it for every UI step:
//
//   axhelper <bundleId> state                  JSON list of labelled controls and texts in the front window
//   axhelper <bundleId> pos <label>            JSON {x, y, w, h} of that control (scrolled into view first)
//   axhelper <bundleId> press <label>          "virtual" press (AXPress)
//   axhelper <bundleId> click <label> [right]  real mouse click on the control's centre
//   axhelper <bundleId> clickat <x> <y> [right]
//   axhelper <bundleId> hover <x> <y>          move the mouse there (shows hover-only buttons)
//   axhelper <bundleId> menuitem <title>       press an item of an open (right-click) menu
//   axhelper <bundleId> menu <menu> <item>     press a menu bar item, e.g. File > New Chat
//   axhelper <bundleId> activate               bring the app to the front (and check it is)
//   axhelper <bundleId> key <keyCode> [cmd]    press a key, ONLY if the app is in front
//   axhelper <bundleId> bounds                 "x,y,w,h" of the front window
//   axhelper - setclipboardimage <png> | setclipboardtext <text> | clearclipboard | saveclipboardimage <png>
//
// Why Swift instead of AppleScript/JXA: those go through "System Events", one
// inter-process message per attribute of every element. Calling the
// Accessibility API directly reads a whole window ~10x faster.
//
// A control's label is its description, title or tooltip (help). Native apps
// often set the description to the generic role name ("button"); that is
// skipped in favour of the title or tooltip.

import Cocoa
import ApplicationServices

struct HelperError: Error { let message: String }

// Long lists we never need (chat history); walking them costs time.
let skipLabels: Set<String> = ["Chats", "Chat history", "Project views"]

// MARK: - Accessibility basics

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func string(_ element: AXUIElement, _ name: String) -> String {
    (attribute(element, name) as? String) ?? ""
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

func role(_ element: AXUIElement) -> String { string(element, kAXRoleAttribute) }

func label(_ element: AXUIElement) -> String {
    let description = string(element, kAXDescriptionAttribute)
    if !description.isEmpty && description != string(element, kAXRoleDescriptionAttribute) { return description }
    let title = string(element, kAXTitleAttribute)
    return title.isEmpty ? string(element, kAXHelpAttribute) : title
}

/// Depth-first walk; `visit` returns true to stop early.
@discardableResult
func walk(_ element: AXUIElement, depth: Int = 0, skipRoles: Set<String> = [], _ visit: (AXUIElement, String, String) -> Bool) -> Bool {
    if depth > 40 { return false }
    for kid in children(element) {
        let kidRole = role(kid)
        if skipRoles.contains(kidRole) { continue }
        let kidLabel = label(kid)
        if visit(kid, kidRole, kidLabel) { return true }
        if skipLabels.contains(kidLabel) { continue }
        if walk(kid, depth: depth + 1, skipRoles: skipRoles, visit) { return true }
    }
    return false
}

func runningApp(_ bundleId: String) throws -> NSRunningApplication {
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first else {
        throw HelperError(message: "\(bundleId) is not running; open the app first")
    }
    return app
}

func appElement(_ bundleId: String) throws -> AXUIElement {
    let element = AXUIElementCreateApplication(try runningApp(bundleId).processIdentifier)
    AXUIElementSetMessagingTimeout(element, 10) // seconds; a hung app must not hang us forever
    return element
}

func frontWindow(_ app: AXUIElement) throws -> AXUIElement {
    for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
        if let window = attribute(app, name) { return window as! AXUIElement }
    }
    if let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement], let first = windows.first { return first }
    throw HelperError(message: "the app has no open window")
}

func find(_ root: AXUIElement, label wanted: String) throws -> AXUIElement {
    var found: AXUIElement?
    walk(root) { element, _, elementLabel in
        if elementLabel == wanted { found = element; return true }
        return false
    }
    guard let element = found else { throw HelperError(message: "control not found: \(wanted)") }
    return element
}

func frame(_ element: AXUIElement) -> CGRect {
    var origin = CGPoint.zero, size = CGSize.zero
    if let value = attribute(element, kAXPositionAttribute) { AXValueGetValue(value as! AXValue, .cgPoint, &origin) }
    if let value = attribute(element, kAXSizeAttribute) { AXValueGetValue(value as! AXValue, .cgSize, &size) }
    return CGRect(origin: origin, size: size)
}

/// The control's position once it stops moving. Right after an answer arrives
/// the page is still laying itself out (images loading), so a position read
/// too early can be outdated by the time the mouse clicks.
func stableFrame(_ element: AXUIElement) -> CGRect {
    var previous = frame(element)
    for _ in 0..<10 { // up to ~1.5 s
        usleep(150_000)
        let current = frame(element)
        if current == previous { return current }
        previous = current
    }
    return previous
}

/// Controls scrolled out of view must be brought into view before a real click.
func scrollIntoView(_ element: AXUIElement) {
    if AXUIElementPerformAction(element, "AXScrollToVisible" as CFString) == .success { usleep(300_000) }
}

func press(_ element: AXUIElement) throws {
    let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
    if result != .success { throw HelperError(message: "press failed (\(result.rawValue))") }
}

// MARK: - Mouse and keyboard

func mouseClick(at point: CGPoint, right: Bool) {
    let button: CGMouseButton = right ? .right : .left
    let (down, up): (CGEventType, CGEventType) = right ? (.rightMouseDown, .rightMouseUp) : (.leftMouseDown, .leftMouseUp)
    // Move first: some controls only react after a hover.
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: button)?.post(tap: .cghidEventTap)
    usleep(30_000)
    for type in [down, up] {
        CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)?.post(tap: .cghidEventTap)
        usleep(30_000)
    }
}

/// Is this app the one that receives keystrokes? NSWorkspace knows. (Asking the
/// Accessibility API for the focused app fails now and then with "cannot
/// complete".) NSWorkspace updates its answer through notifications, so code
/// that waits for a change must let the run loop handle them (see `wait`).
func isFront(_ bundleId: String) throws -> Bool {
    NSWorkspace.shared.frontmostApplication?.processIdentifier == (try runningApp(bundleId).processIdentifier)
}

/// Sleeps while still handling system notifications (keeps NSWorkspace current).
func wait(_ seconds: TimeInterval) {
    RunLoop.current.run(until: Date(timeIntervalSinceNow: seconds))
}

func activate(_ bundleId: String) throws {
    let app = try runningApp(bundleId)
    app.activate(options: [.activateAllWindows])
    for attempt in 0..<40 { // up to ~2 s
        if try isFront(bundleId) { return }
        if attempt == 10 {
            // Since macOS 14 an app may refuse to be activated by another app;
            // `open -b` goes through Launch Services, which always brings it forward.
            let open = Process()
            open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            open.arguments = ["-b", bundleId]
            try open.run()
            open.waitUntilExit()
        }
        wait(0.05)
    }
    throw HelperError(message: "\(bundleId) did not come to the front")
}

func pressKey(_ bundleId: String, keyCode: CGKeyCode, command: Bool) throws {
    // Checked right before the key, so keystrokes never go to another app.
    guard try isFront(bundleId) else { throw HelperError(message: "\(bundleId) is not in front; not typing") }
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: down)
        if command { event?.flags = .maskCommand }
        event?.post(tap: .cghidEventTap)
        usleep(20_000)
    }
}

// MARK: - Commands

func json(_ object: Any) throws -> String {
    String(data: try JSONSerialization.data(withJSONObject: object), encoding: .utf8)!
}

func state(_ window: AXUIElement) throws -> String {
    var items: [[String: Any]] = []
    walk(window) { element, elementRole, elementLabel in
        if elementRole == kAXStaticTextRole {
            let text = (attribute(element, kAXValueAttribute) as? String) ?? elementLabel
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { items.append(["role": elementRole, "text": text]) }
            return false
        }
        // Unlabelled images are kept: Gemini's attachment previews have no label.
        if elementLabel.isEmpty && elementRole != kAXImageRole { return false }
        var item: [String: Any] = ["role": elementRole, "label": elementLabel]
        // Values only matter for text fields (typed text) and toggles (on/off).
        if [kAXTextAreaRole, kAXTextFieldRole, kAXCheckBoxRole].contains(elementRole) {
            if let text = attribute(element, kAXValueAttribute) as? String { item["value"] = text }
            else if let number = attribute(element, kAXValueAttribute) as? NSNumber { item["value"] = number }
        }
        items.append(item)
        return false
    }
    return try json(items)
}

func clipboardCommand(_ command: String, _ args: [String]) throws -> String {
    let pasteboard = NSPasteboard.general
    switch command {
    case "setclipboardimage":
        guard let data = FileManager.default.contents(atPath: args[0]) else { throw HelperError(message: "cannot read \(args[0])") }
        pasteboard.clearContents()
        guard pasteboard.setData(data, forType: .png) else { throw HelperError(message: "cannot put the image on the clipboard") }
    case "setclipboardtext":
        pasteboard.clearContents()
        guard pasteboard.setString(args[0], forType: .string) else { throw HelperError(message: "cannot put the text on the clipboard") }
    case "clearclipboard":
        pasteboard.clearContents()
    case "saveclipboardimage":
        // Apps copy images as PNG or TIFF; TIFF is converted to PNG.
        var data = pasteboard.data(forType: .png)
        if data == nil, let tiff = pasteboard.data(forType: .tiff) {
            data = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:])
        }
        guard let png = data else { return "none" }
        try png.write(to: URL(fileURLWithPath: args[0]), options: .atomic)
        return "saved"
    default:
        throw HelperError(message: "unknown command: \(command)")
    }
    return "ok"
}

func run(_ arguments: [String]) throws -> String {
    guard arguments.count >= 2 else { throw HelperError(message: "usage: axhelper <bundleId> <command> [args...]") }
    let bundleId = arguments[0], command = arguments[1], args = Array(arguments.dropFirst(2))
    if command.contains("clipboard") { return try clipboardCommand(command, args) }

    guard AXIsProcessTrusted() else {
        throw HelperError(message: "no Accessibility permission: allow your terminal app in System Settings > Privacy & Security > Accessibility")
    }
    let app = try appElement(bundleId)

    switch command {
    case "state":
        return try state(try frontWindow(app))
    case "pos":
        let element = try find(try frontWindow(app), label: args[0])
        scrollIntoView(element)
        let rect = stableFrame(element)
        return try json(["x": rect.minX, "y": rect.minY, "w": rect.width, "h": rect.height])
    case "press":
        try press(try find(try frontWindow(app), label: args[0]))
    case "click":
        let element = try find(try frontWindow(app), label: args[0])
        scrollIntoView(element)
        let rect = stableFrame(element)
        mouseClick(at: CGPoint(x: rect.midX, y: rect.midY), right: args.count > 1 && args[1] == "right")
    case "clickat":
        guard args.count >= 2, let x = Double(args[0]), let y = Double(args[1]) else { throw HelperError(message: "clickat needs x and y") }
        mouseClick(at: CGPoint(x: x, y: y), right: args.count > 2 && args[2] == "right")
    case "hover":
        guard args.count >= 2, let x = Double(args[0]), let y = Double(args[1]) else { throw HelperError(message: "hover needs x and y") }
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left)?.post(tap: .cghidEventTap)
    case "menuitem":
        // An open right-click menu hangs off the app element; the menu bar is skipped.
        var item: AXUIElement?
        walk(app, skipRoles: [kAXMenuBarRole]) { element, elementRole, _ in
            if elementRole == kAXMenuItemRole && string(element, kAXTitleAttribute) == args[0] { item = element; return true }
            return false
        }
        guard let menuItem = item else { throw HelperError(message: "menu item not found: \(args[0])") }
        try press(menuItem)
    case "menu":
        guard let menuBar = attribute(app, kAXMenuBarAttribute) else { throw HelperError(message: "no menu bar") }
        guard let barItem = children(menuBar as! AXUIElement).first(where: { string($0, kAXTitleAttribute) == args[0] }),
              let menu = children(barItem).first,
              let menuItem = children(menu).first(where: { string($0, kAXTitleAttribute) == args[1] })
        else { throw HelperError(message: "menu item not found: \(args[0]) > \(args[1])") }
        try press(menuItem)
    case "activate":
        try activate(bundleId)
    case "key":
        guard let code = UInt16(args.first ?? "") else { throw HelperError(message: "key needs a key code") }
        try pressKey(bundleId, keyCode: code, command: args.count > 1 && args[1] == "cmd")
    case "bounds":
        let rect = frame(try frontWindow(app))
        return "\(Int(rect.minX)),\(Int(rect.minY)),\(Int(rect.width)),\(Int(rect.height))"
    default:
        throw HelperError(message: "unknown command: \(command)")
    }
    return "ok"
}

do {
    print(try run(Array(CommandLine.arguments.dropFirst())))
} catch let error as HelperError {
    FileHandle.standardError.write((error.message + "\n").data(using: .utf8)!)
    exit(1)
} catch {
    FileHandle.standardError.write("\(error)\n".data(using: .utf8)!)
    exit(1)
}
