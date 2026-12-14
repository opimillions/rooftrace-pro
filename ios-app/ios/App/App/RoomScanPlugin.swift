import Foundation
import UIKit
import SwiftUI
import Capacitor
import RoomPlan
import CoreMotion
import ARKit
import AudioToolbox

/// JS: Capacitor.Plugins.RoomScan
///   isSupported() → { supported }
///   scan()        → { cancelled: true } | { scan, counts, rooms: [{ scan, counts }, …] }
///                   Whole-home: rooms are scanned one after another in one AR session, so they
///                   share one coordinate space. `scan`/`counts` = first room (older web pages).
/// The web page then names each room and POSTs it to /api/interior/properties/:id/rooms.
@objc(RoomScanPlugin)
public class RoomScanPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RoomScanPlugin"
    public let jsName = "RoomScan"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isSupported", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearSavedScan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startMotion", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "motionSample", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopMotion", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "walkSupported", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "walkRoom", returnType: CAPPluginReturnPromise),
    ]

    // MARK: Touch the walls with camera tracking (ARKit world tracking — any modern iPhone, no LiDAR).
    // Returns one touch per wall: where the phone was (metres, floor plane) and which way the wall faces.
    @objc func walkSupported(_ call: CAPPluginCall) {
        call.resolve(["supported": ARWorldTrackingConfiguration.isSupported])
    }

    @objc func walkRoom(_ call: CAPPluginCall) {
        guard ARWorldTrackingConfiguration.isSupported else {
            call.reject("Camera tracking isn't available on this device.")
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self, let presenter = self.bridge?.viewController else {
                call.reject("Could not open the wall walk."); return
            }
            var host: UIHostingController<WallWalkScreen>!
            let screen = WallWalkScreen { outcome in
                host.dismiss(animated: true) {
                    switch outcome {
                    case .cancelled:
                        call.resolve(["cancelled": true])
                    case .done(let touches):
                        call.resolve(["touches": touches.map { ["x": $0.x, "y": $0.y, "heading": $0.heading] }])
                    }
                }
            }
            host = UIHostingController(rootView: screen)
            host.modalPresentationStyle = .fullScreen
            presenter.present(host, animated: true)
        }
    }

    // MARK: Touch the walls — direction the back of the phone faces, from CoreMotion.
    // Uses the full attitude (no Euler angles), so it stays accurate with the phone
    // standing straight up against a wall, where the web page's sensor angles break down.
    private let motion = CMMotionManager()

    @objc func startMotion(_ call: CAPPluginCall) {
        guard motion.isDeviceMotionAvailable else { call.reject("Motion sensors not available"); return }
        if !motion.isDeviceMotionActive {
            motion.deviceMotionUpdateInterval = 1.0 / 30.0
            let frames = CMMotionManager.availableAttitudeReferenceFrames()
            let frame: CMAttitudeReferenceFrame = frames.contains(.xArbitraryCorrectedZVertical) ? .xArbitraryCorrectedZVertical : .xArbitraryZVertical
            motion.startDeviceMotionUpdates(using: frame)
        }
        call.resolve(["started": true])
    }

    @objc func motionSample(_ call: CAPPluginCall) {
        guard let m = motion.deviceMotion else { call.resolve(["ready": false]); return }
        let r = m.attitude.rotationMatrix
        let g = m.gravity
        // Device +Z (out of the screen) in the reference frame. CoreMotion's matrix convention
        // is checked against gravity so the right row/column is used.
        let rowZ = (r.m31, r.m32, r.m33), colZ = (r.m13, r.m23, r.m33)
        // gravity (device frame) z-component equals -(Z axis · up); pick the reading that matches the other components
        let rowG = (-r.m13, -r.m23, -r.m33), colG = (-r.m31, -r.m32, -r.m33)
        let errRow = abs(rowG.0 - g.x) + abs(rowG.1 - g.y) + abs(rowG.2 - g.z)
        let errCol = abs(colG.0 - g.x) + abs(colG.1 - g.y) + abs(colG.2 - g.z)
        let z = errRow <= errCol ? rowZ : colZ
        let bx = -z.0, by = -z.1, bz = -z.2        // back of the phone
        var heading = atan2(bx, by) * 180 / .pi
        if heading < 0 { heading += 360 }
        call.resolve([
            "ready": true,
            "heading": heading,
            "horiz": (bx * bx + by * by).squareRoot(),
            "vert": bz,
            "t": m.timestamp * 1000,
        ])
    }

    @objc func stopMotion(_ call: CAPPluginCall) {
        if motion.isDeviceMotionActive { motion.stopDeviceMotionUpdates() }
        call.resolve()
    }

    /// The web app calls this after the rooms are saved to the server (or discarded).
    @objc func clearSavedScan(_ call: CAPPluginCall) {
        ScanStore.clear()
        call.resolve()
    }

    @objc func isSupported(_ call: CAPPluginCall) {
        call.resolve(["supported": RoomCaptureSession.isSupported])
    }

    @objc func scan(_ call: CAPPluginCall) {
        guard RoomCaptureSession.isSupported else {
            call.reject("Room scanning needs an iPhone with a LiDAR scanner (iPhone 12 Pro or newer Pro models).")
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self, let presenter = self.bridge?.viewController else {
                call.reject("Scanner could not open."); return
            }
            var host: UIHostingController<RoomScanScreen>!
            let screen = RoomScanScreen { outcome in
                host.dismiss(animated: true) {
                    switch outcome {
                    case .cancelled:
                        call.resolve(["cancelled": true])
                    case .failed(let message):
                        call.reject(message)
                    case .captured(let rooms):
                        do {
                            let list: [[String: Any]] = try rooms.map { room in
                                let data = try JSONEncoder().encode(RoomExport.payload(from: room))
                                let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
                                return [
                                    "scan": json,
                                    "counts": [
                                        "walls": room.walls.count,
                                        "doors": room.doors.count,
                                        "windows": room.windows.count,
                                        "openings": room.openings.count,
                                        "objects": room.objects.count,
                                    ],
                                ]
                            }
                            guard let first = list.first else { call.resolve(["cancelled": true]); return }
                            call.resolve(["scan": first["scan"]!, "counts": first["counts"]!, "rooms": list])
                        } catch {
                            call.reject("Could not read the scan: \(error.localizedDescription)")
                        }
                    }
                }
            }
            host = UIHostingController(rootView: screen)
            host.modalPresentationStyle = .fullScreen
            presenter.present(host, animated: true)
        }
    }
}

enum ScanOutcome {
    case cancelled
    case failed(String)
    case captured([CapturedRoom])
}

/// Saves the scan to the phone as you go: every finished room, plus the room in progress
/// every few seconds. If the scanner hangs, crashes or hits "scene exceeded limit", the next
/// scan picks these rooms back up. Cleared once the web app has saved the rooms.
enum ScanStore {
    struct Saved: Codable {
        var rooms: [CapturedRoom]
        var partial: CapturedRoom?
        var updated: Date
    }
    private static var url: URL {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("RoomScan", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("in-progress.json")
    }
    private static let queue = DispatchQueue(label: "RoomScan.store")

    static func save(rooms: [CapturedRoom], partial: CapturedRoom?) {
        let snap = Saved(rooms: rooms, partial: partial, updated: Date())
        queue.async {
            if let data = try? JSONEncoder().encode(snap) { try? data.write(to: url, options: .atomic) }
        }
    }
    /// Rooms from an unfinished scan (kept for 3 days).
    static func load() -> Saved? {
        guard let data = try? Data(contentsOf: url),
              let s = try? JSONDecoder().decode(Saved.self, from: data),
              Date().timeIntervalSince(s.updated) < 3 * 24 * 3600,
              !(s.rooms.isEmpty && (s.partial?.walls.isEmpty ?? true)) else { return nil }
        return s
    }
    static func clear() { queue.async { try? FileManager.default.removeItem(at: url) } }
}

/// The scan ended before RoomPlan found any walls.
struct ScanStoppedError: LocalizedError {
    var errorDescription: String? { "the scan ended before any walls were found. Tap Scan Again." }
}

/// Plain-English text for RoomPlan's errors.
func friendlyScanError(_ error: Error) -> String {
    if let e = error as? RoomCaptureSession.CaptureError {
        switch e {
        case .exceedSceneSizeLimit:
            return "This area is too big for one scan. Scan one room at a time (up to about 30 × 30 ft), then add the next room."
        case .worldTrackingFailure:
            return "The phone lost track of where it was. Move slower, keep the lights on, and avoid pointing at mirrors, windows or blank walls."
        case .deviceTooHot:
            return "The phone is too hot to scan. Let it cool down for a few minutes and try again."
        default:
            break
        }
    }
    return "The scan stopped: \(error.localizedDescription)"
}

/// RoomPlan's capture view: live coaching while scanning, then the finished 3D model.
final class RoomCaptureViewController: UIViewController, RoomCaptureViewDelegate, RoomCaptureSessionDelegate {
    private var captureView: RoomCaptureView!
    private var started = false
    /// One AR session for the whole home: every room lands in the same coordinate space (iOS 17 MultiRoom).
    private let arSession = ARSession()
    /// The room as RoomPlan last reported it mid-scan: the fallback when the session dies with an error.
    private var lastLiveRoom: CapturedRoom?
    /// Set once this room's scan has handed back a result or an error, so it is delivered only once.
    private var delivered = false
    /// The capture session has stopped (Done, or an error such as "scene exceeded limit").
    private var ended = false
    /// Counts room scans, so a timer from an earlier room never touches the current one.
    private var generation = 0
    /// Live counts while scanning (doors incl. open doorways, windows).
    var onLiveCounts: ((Int, Int) -> Void)?
    /// Widest stretch of the room in progress, in feet (to warn before RoomPlan's size limit).
    var onLiveSpan: ((Double) -> Void)?
    /// The room as it stands mid-scan (for the on-device autosave).
    var onLiveRoom: ((CapturedRoom) -> Void)?
    /// Called with the finished room, plus a warning when the scan ended early but kept what it captured.
    var onResult: ((CapturedRoom, String?) -> Void)?
    var onError: ((Error) -> Void)?

    override func viewDidLoad() {
        super.viewDidLoad()
        captureView = RoomCaptureView(frame: view.bounds, arSession: arSession)
        captureView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        captureView.delegate = self
        captureView.captureSession.delegate = self
        view.addSubview(captureView)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        runSession()
    }

    private func runSession() {
        lastLiveRoom = nil; delivered = false; ended = false; generation += 1
        captureView.captureSession.run(configuration: RoomCaptureSession.Configuration())
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        captureView.captureSession.stop()          // pauses the AR session too
    }

    /// End this room's scan but keep AR tracking alive, so the next room lines up with this one.
    /// If the session already died (e.g. "scene exceeded limit"), keep what was scanned instead.
    func finish() {
        if ended { salvage(error: nil); return }
        captureView.captureSession.stop(pauseARSession: false)
        // Safety net: if RoomPlan never hands back a room, use the last live one.
        let gen = generation
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
            guard let self, self.generation == gen, !self.delivered else { return }
            self.salvage(error: nil)
        }
    }

    /// Scan the next room (same AR session / coordinate space).
    func nextRoom() { runSession() }

    /// Start this room over in the same screen (after an error or a bad scan).
    func restart() {
        if !ended { captureView.captureSession.stop(pauseARSession: false) }
        runSession()
    }

    func captureSession(_ session: RoomCaptureSession, didUpdate room: CapturedRoom) {
        let doors = room.doors.count + room.openings.count, windows = room.windows.count
        let span = Self.spanFeet(room)
        DispatchQueue.main.async { [weak self] in
            self?.lastLiveRoom = room
            self?.onLiveCounts?(doors, windows)
            self?.onLiveSpan?(span)
            self?.onLiveRoom?(room)
        }
    }

    /// RoomPlan stopped this room's scan. On an error (scene too big, tracking lost, too hot)
    /// the capture view may never present a result, so build the room ourselves.
    func captureSession(_ session: RoomCaptureSession, didEndWith data: CapturedRoomData, error: Error?) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.ended = true
            guard let error, !self.delivered else { return }
            Task { @MainActor in
                if let room = try? await RoomBuilder(options: [.beautifyObjects]).capturedRoom(from: data),
                   !room.walls.isEmpty {
                    self.deliver(room, warning: friendlyScanError(error))
                } else {
                    self.salvage(error: error)
                }
            }
        }
    }

    /// Hand back the last room RoomPlan showed while scanning, or the error if there is none.
    private func salvage(error: Error?) {
        if let room = lastLiveRoom, !room.walls.isEmpty {
            deliver(room, warning: error.map(friendlyScanError)
                    ?? "The scan stopped early.")
        } else if !delivered {
            delivered = true
            onError?(error ?? ScanStoppedError())
        }
    }

    private func deliver(_ room: CapturedRoom, warning: String?) {
        guard !delivered else { return }
        delivered = true
        onResult?(room, warning)
    }

    // Always try to process what was captured, even when the session ended with an error
    // (e.g. "scene exceeded limit"): RoomPlan can usually still build the part already scanned.
    func captureView(shouldPresent roomDataForProcessing: CapturedRoomData, error: Error?) -> Bool {
        return true
    }

    func captureView(didPresent processedResult: CapturedRoom, error: Error?) {
        if !processedResult.walls.isEmpty {
            deliver(processedResult, warning: error.map(friendlyScanError))
        } else if let error {
            salvage(error: error)
        } else {
            deliver(processedResult, warning: nil)
        }
    }

    /// Widest stretch of the walls found so far, in feet, across the floor.
    nonisolated static func spanFeet(_ room: CapturedRoom) -> Double {
        var xs: [Float] = [], zs: [Float] = []
        for w in room.walls {
            let c = w.transform.columns.3, d = w.transform.columns.0
            let half = w.dimensions.x / 2
            xs += [c.x - d.x * half, c.x + d.x * half]
            zs += [c.z - d.z * half, c.z + d.z * half]
        }
        guard let x0 = xs.min(), let x1 = xs.max(), let z0 = zs.min(), let z1 = zs.max() else { return 0 }
        return Double(max(x1 - x0, z1 - z0)) * 3.28084
    }
}

final class ScanModel: ObservableObject {
    let vc = RoomCaptureViewController()
    @Published var rooms: [CapturedRoom] = []     // rooms already accepted in this whole-home scan
    @Published var liveDoors = 0
    @Published var liveWindows = 0
    @Published var liveSpanFt: Double = 0  // widest stretch of the room in progress
    @Published var result: CapturedRoom?
    @Published var finishing = false
    @Published var errorText: String?      // scan failed, nothing usable
    @Published var warningText: String?    // scan ended early, partial room kept
    @Published var resumedCount = 0        // rooms picked back up from an unfinished scan
    private var lastAutosave = Date.distantPast

    init() {
        // Pick up an unfinished scan (hang, crash, or "too large") where it left off
        if let saved = ScanStore.load() {
            rooms = saved.rooms
            if let p = saved.partial, !p.walls.isEmpty { rooms.append(p) }
            resumedCount = rooms.count
        }
        vc.onResult = { [weak self] room, warning in
            DispatchQueue.main.async {
                guard let self else { return }
                self.result = room; self.warningText = warning; self.errorText = nil; self.finishing = false
                ScanStore.save(rooms: self.rooms, partial: room)       // finished room is safe on the phone
            }
        }
        vc.onError = { [weak self] err in
            DispatchQueue.main.async { self?.errorText = friendlyScanError(err); self?.finishing = false }
        }
        vc.onLiveCounts = { [weak self] d, w in self?.liveDoors = d; self?.liveWindows = w }
        vc.onLiveSpan = { [weak self] ft in self?.liveSpanFt = ft }
        // Room in progress: autosave every 4 seconds
        vc.onLiveRoom = { [weak self] room in
            guard let self, Date().timeIntervalSince(self.lastAutosave) > 4, !room.walls.isEmpty else { return }
            self.lastAutosave = Date()
            ScanStore.save(rooms: self.rooms, partial: room)
        }
    }

    /// Drop the rooms picked up from the last scan and start fresh.
    func discardResumed() {
        rooms.removeAll(); resumedCount = 0
        ScanStore.clear()
    }

    /// Keep this room and start scanning the next one.
    func addNextRoom() {
        guard let r = result else { return }
        rooms.append(r)
        ScanStore.save(rooms: rooms, partial: nil)
        result = nil; warningText = nil; errorText = nil; finishing = false
        liveDoors = 0; liveWindows = 0; liveSpanFt = 0
        vc.nextRoom()
    }

    /// Every room scanned so far, including the one on screen.
    var allRooms: [CapturedRoom] { rooms + (result.map { [$0] } ?? []) }

    func scanAgain() {
        result = nil; errorText = nil; warningText = nil; finishing = false
        liveDoors = 0; liveWindows = 0; liveSpanFt = 0
        vc.restart()
    }
}

struct CaptureRepresentable: UIViewControllerRepresentable {
    let vc: RoomCaptureViewController
    func makeUIViewController(context: Context) -> RoomCaptureViewController { vc }
    func updateUIViewController(_ uiViewController: RoomCaptureViewController, context: Context) {}
}

struct RoomScanScreen: View {
    let onFinish: (ScanOutcome) -> Void
    @StateObject private var model = ScanModel()
    private let gold = Color(red: 0.96, green: 0.62, blue: 0.04)

    var body: some View {
        ZStack {
            CaptureRepresentable(vc: model.vc).ignoresSafeArea()
            VStack {
                HStack {
                    Button(model.rooms.isEmpty ? "Cancel" : "Close") { onFinish(.cancelled) }   // saved rooms stay on the phone
                        .buttonStyle(.bordered).tint(.white)
                        .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 8))   // readable on a white screen
                    Spacer()
                    if model.result != nil {
                        Button { model.scanAgain() } label: { Text("Rescan") }
                            .buttonStyle(.bordered).tint(.white)
                        Button { model.addNextRoom() } label: {
                            Label("Next Room", systemImage: "plus")
                        }
                        .buttonStyle(.bordered).tint(.white)
                        Button { onFinish(.captured(model.allRooms)) } label: {
                            Text(model.allRooms.count > 1 ? "Finish (\(model.allRooms.count))" : "Finish").bold()
                        }
                        .buttonStyle(.borderedProminent).tint(gold)
                    } else if model.errorText != nil {
                        // The session has ended: Done would do nothing, so offer a fresh scan instead
                        Button { model.scanAgain() } label: {
                            Label("Scan Again", systemImage: "arrow.clockwise").bold()
                        }
                        .buttonStyle(.borderedProminent).tint(gold)
                        if !model.rooms.isEmpty {
                            Button { onFinish(.captured(model.rooms)) } label: { Text("Finish (\(model.rooms.count))").bold() }
                                .buttonStyle(.bordered).tint(.white)
                        }
                    } else {
                        Button {
                            model.finishing = true
                            model.vc.finish()
                        } label: {
                            if model.finishing { ProgressView() } else { Text("Done").bold() }
                        }
                        .buttonStyle(.borderedProminent).tint(gold)
                        .disabled(model.finishing)
                        // Rooms already saved (e.g. picked up from a scan that hung): finish without another room
                        if !model.rooms.isEmpty && !model.finishing {
                            Button { onFinish(.captured(model.rooms)) } label: { Text("Finish (\(model.rooms.count))").bold() }
                                .buttonStyle(.bordered).tint(.white)
                        }
                    }
                }
                .padding()
                // Live badge, like "✓ 7 doorways detected"
                if model.result == nil && model.errorText == nil && (model.liveDoors + model.liveWindows) > 0 {
                    Label("\(model.liveDoors) doorway\(model.liveDoors == 1 ? "" : "s") · \(model.liveWindows) window\(model.liveWindows == 1 ? "" : "s") detected", systemImage: "checkmark")
                        .font(.footnote.bold()).foregroundStyle(.white).padding(.horizontal, 12).padding(.vertical, 6)
                        .background(.green.opacity(0.85), in: Capsule())
                }
                if model.resumedCount > 0 && model.result == nil {
                    HStack(spacing: 8) {
                        Text("Picked up your last scan: \(model.resumedCount) room\(model.resumedCount == 1 ? "" : "s") saved. Keep going.")
                            .font(.caption.bold()).foregroundStyle(.black)
                        Button("Start over") { model.discardResumed() }
                            .font(.caption.bold()).buttonStyle(.bordered).tint(.black)
                    }
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(gold.opacity(0.95), in: RoundedRectangle(cornerRadius: 10))
                    .padding(.horizontal)
                }
                if !model.rooms.isEmpty {
                    Text("Room \(model.rooms.count + (model.result == nil ? 1 : 0)) of your home · \(model.rooms.count) saved")
                        .font(.caption.bold()).foregroundStyle(.white).padding(.horizontal, 10).padding(.vertical, 4)
                        .background(.black.opacity(0.55), in: Capsule())
                }
                Spacer()
                // RoomPlan stops a scan that covers more than about one big room: warn before it does
                if model.result == nil && model.errorText == nil && !model.finishing && model.liveSpanFt >= 26 {
                    Text("This scan is about \(Int(model.liveSpanFt.rounded())) ft across — near the one-scan limit. Tap Done now, then Next Room for the next room.")
                        .font(.footnote.bold()).foregroundStyle(.black).multilineTextAlignment(.center).padding(10)
                        .background(gold.opacity(0.95), in: RoundedRectangle(cornerRadius: 10))
                        .padding(.horizontal).padding(.bottom, 8)
                }
                if let w = model.warningText, model.result != nil {
                    Text(w + " What was scanned is kept — tap Next Room or Finish to keep it, or Rescan.")
                        .font(.footnote).foregroundStyle(.black).multilineTextAlignment(.center).padding(10)
                        .background(gold.opacity(0.95), in: RoundedRectangle(cornerRadius: 10))
                        .padding(.horizontal).padding(.bottom, 30)
                } else if let e = model.errorText {
                    Text(e).font(.footnote).foregroundStyle(.white).padding(10)
                        .background(.red.opacity(0.85), in: RoundedRectangle(cornerRadius: 10))
                        .padding(.bottom, 30)
                } else if model.result == nil {
                    Text(model.rooms.isEmpty
                         ? "Scan one room at a time. Walk the room slowly with the camera on the walls — every corner, door and window — then tap Done."
                         : "Walk into the next room and scan it the same way, then tap Done. Keep the phone pointed ahead as you walk between rooms.")
                        .font(.footnote).foregroundStyle(.white).multilineTextAlignment(.center).padding(10)
                        .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 10))
                        .padding(.horizontal).padding(.bottom, 30)
                } else {
                    Text("Room done. Tap Next Room to scan another room of the house, or Finish to name and save the rooms.")
                        .font(.footnote).foregroundStyle(.white).multilineTextAlignment(.center).padding(10)
                        .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 10))
                        .padding(.horizontal).padding(.bottom, 30)
                }
            }
        }
    }
}


// MARK: - Wall walk (camera tracking)

struct WallTouch {
    let x: Double        // metres, floor plane (east-ish)
    let y: Double        // metres, floor plane (north-ish)
    let heading: Double  // degrees clockwise: direction the back of the phone faced (out through the wall)
}

enum WalkOutcome {
    case cancelled
    case done([WallTouch])
}

private func angleDiff(_ a: Double, _ b: Double) -> Double {
    var d = (a - b).truncatingRemainder(dividingBy: 360)
    if d < -180 { d += 360 }
    if d > 180 { d -= 360 }
    return abs(d)
}

final class WallWalkModel: NSObject, ObservableObject, ARSessionDelegate {
    let sceneView = ARSCNView(frame: .zero)
    @Published var touches: [WallTouch] = []
    @Published var status = "Hold the phone up and slowly look around the room."
    @Published var ready = false
    @Published var finished = false
    @Published var flash = false

    private struct Sample { let t: TimeInterval; let x: Double; let y: Double; let h: Double }
    private var samples: [Sample] = []
    private var normalSince: TimeInterval?
    private var needRelease = false

    func start() {
        sceneView.session.delegate = self
        sceneView.automaticallyUpdatesLighting = true
        let cfg = ARWorldTrackingConfiguration()
        cfg.worldAlignment = .gravity
        sceneView.session.run(cfg, options: [.resetTracking, .removeExistingAnchors])
    }

    func stop() { sceneView.session.pause() }

    func undo() {
        guard !touches.isEmpty else { return }
        touches.removeLast()
        samples.removeAll()
        status = touches.isEmpty ? "Press the back of the phone flat on wall 1 and hold still." :
            "Press the phone on wall \(touches.count + 1)."
    }

    func session(_ session: ARSession, didUpdate frame: ARFrame) {
        let t = frame.timestamp
        let cam = frame.camera
        if case .normal = cam.trackingState {
            if normalSince == nil { normalSince = t }
        } else if !ready {
            normalSince = nil
        }
        if !ready {
            if let since = normalSince, t - since > 1.5 {
                ready = true
                status = "Press the back of the phone flat on wall 1 and hold still."
            }
            return
        }
        if finished { return }

        let m = cam.transform
        // The back camera looks along -Z of the camera transform: out through the wall when pressed on it.
        let fx = Double(-m.columns.2.x), fy = Double(-m.columns.2.y), fz = Double(-m.columns.2.z)
        let horiz: Double = (fx * fx + fz * fz).squareRoot()
        let upright = horiz > 0.95 && abs(fy) < 0.3
        if !upright {
            samples.removeAll()
            needRelease = false
            return
        }
        if needRelease { return }
        // Floor-plane coordinates: X = x, Y = -z, so headings run clockwise like a compass.
        var h: Double = atan2(fx, -fz) * 180 / Double.pi
        if h < 0 { h += 360 }
        samples.append(Sample(t: t, x: Double(m.columns.3.x), y: Double(-m.columns.3.z), h: h))
        while let first = samples.first, t - first.t > 1.3 { samples.removeFirst() }
        guard samples.count >= 20, let first = samples.first, t - first.t > 1.1 else { return }

        var sx = 0.0, sy = 0.0
        for s in samples {
            let r: Double = s.h * Double.pi / 180
            sx += sin(r)
            sy += cos(r)
        }
        var mean: Double = atan2(sx, sy) * 180 / Double.pi
        if mean < 0 { mean += 360 }
        var spread = 0.0
        var move = 0.0
        for s in samples {
            let dh: Double = angleDiff(s.h, mean)
            let dx: Double = s.x - first.x
            let dy: Double = s.y - first.y
            let dist: Double = (dx * dx + dy * dy).squareRoot()
            spread = max(spread, dh)
            move = max(move, dist)
        }
        guard spread < 2.0, move < 0.04 else { return }

        // Still on the wall we just saved? Wait for the next one.
        if let last = touches.last, angleDiff(mean, last.heading) < 35 { samples.removeAll(); return }

        // Pressed wall 1 again after going around: done.
        if touches.count >= 3, angleDiff(mean, touches[0].heading) < 25 {
            beep()
            finished = true
            status = "Room closed."
            return
        }

        // Position at the moment of contact (before the covered camera can drift).
        touches.append(WallTouch(x: first.x, y: first.y, heading: mean))
        beep()
        samples.removeAll()
        needRelease = true
        status = "Wall \(touches.count) saved. Walk to the next wall on your right."
    }

    private func beep() {
        AudioServicesPlaySystemSound(1057)
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        flash = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in self?.flash = false }
    }
}

struct ARSceneRepresentable: UIViewRepresentable {
    let view: ARSCNView
    func makeUIView(context: Context) -> ARSCNView { view }
    func updateUIView(_ uiView: ARSCNView, context: Context) {}
}

struct WallWalkScreen: View {
    let onFinish: (WalkOutcome) -> Void
    @StateObject private var model = WallWalkModel()
    private let gold = Color(red: 0.96, green: 0.62, blue: 0.04)

    var body: some View {
        ZStack {
            ARSceneRepresentable(view: model.sceneView).ignoresSafeArea()
            if model.flash { Color.green.opacity(0.35).ignoresSafeArea() }
            VStack {
                HStack {
                    Button("Cancel") { model.stop(); onFinish(.cancelled) }
                        .buttonStyle(.bordered).tint(.white)
                    Spacer()
                    Text("\(model.touches.count) wall\(model.touches.count == 1 ? "" : "s")")
                        .bold().foregroundStyle(.white)
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .background(.black.opacity(0.55), in: Capsule())
                }
                .padding()
                Spacer()
                VStack(spacing: 12) {
                    Text(model.status)
                        .font(.headline).foregroundStyle(.white).multilineTextAlignment(.center)
                    if model.ready && model.touches.isEmpty {
                        Text("Go clockwise: after each beep, move to the wall on your right. Press wall 1 again at the end.")
                            .font(.footnote).foregroundStyle(.white.opacity(0.85)).multilineTextAlignment(.center)
                    }
                    HStack(spacing: 12) {
                        if !model.touches.isEmpty {
                            Button("Undo") { model.undo() }.buttonStyle(.bordered).tint(.white)
                        }
                        if model.touches.count >= 3 {
                            Button { model.stop(); onFinish(.done(model.touches)) } label: {
                                Text("Done").bold()
                            }
                            .buttonStyle(.borderedProminent).tint(gold)
                        }
                    }
                }
                .padding()
                .frame(maxWidth: .infinity)
                .background(.black.opacity(0.6), in: RoundedRectangle(cornerRadius: 14))
                .padding()
            }
        }
        .onAppear { model.start() }
        .onDisappear { model.stop() }
        .onChange(of: model.finished) { _, done in
            if done { model.stop(); onFinish(.done(model.touches)) }
        }
    }
}
