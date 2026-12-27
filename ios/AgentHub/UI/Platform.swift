// The two pieces of UIKit the app needs: the camera that reads the pairing QR code, and the system's file picker.
import SwiftUI
import UIKit
import AVFoundation
import UniformTypeIdentifiers

// ---------------------------------------------------------------------------------------------------------------------
// Pairing by QR code
// ---------------------------------------------------------------------------------------------------------------------
struct ScannerScreen: View {
    let onCode: (String) -> Void
    let onPaste: () -> Void
    let onClose: () -> Void
    @State private var status = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var unavailable = false

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if status == .authorized && !unavailable {
                QRCamera(onCode: onCode, onUnavailable: { unavailable = true }).ignoresSafeArea()
            } else if status == .notDetermined {
                ProgressView().tint(.white)
            } else {
                VStack(spacing: 14) {
                    Text(unavailable ? "这台设备没有可用的相机" : "没有相机权限").font(.system(size: 18, weight: .semibold)).foregroundColor(.white)
                    Text(unavailable ? "可以改用「粘贴配对码」。" : "在系统设置里允许 AgentHub 使用相机，或者改用「粘贴配对码」。").font(.system(size: 14)).foregroundColor(.white.opacity(0.75)).multilineTextAlignment(.center)
                    if !unavailable {
                        Button("打开系统设置") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                        }
                        .font(.system(size: 16, weight: .semibold)).foregroundColor(Palette.night.brand)
                    }
                    Button("粘贴配对码", action: onPaste).font(.system(size: 16, weight: .semibold)).foregroundColor(Palette.night.brand)
                }
                .padding(32)
            }
            VStack {
                HStack {
                    Button(action: onClose) {
                        Image(systemName: "xmark").font(.system(size: 17, weight: .semibold)).foregroundColor(.white)
                            .frame(width: 40, height: 40).background(Circle().fill(Color.black.opacity(0.45)))
                    }
                    .accessibilityLabel("关闭")
                    Spacer()
                }
                Spacer()
                if status == .authorized && !unavailable {
                    Text("对准电脑上 AgentHub 显示的二维码").font(.system(size: 15)).foregroundColor(.white)
                        .padding(.horizontal, 16).padding(.vertical, 10)
                        .background(Capsule().fill(Color.black.opacity(0.55)))
                        .padding(.bottom, 28)
                }
            }
            .padding(16)
        }
        .onAppear {
            guard status == .notDetermined else { return }
            AVCaptureDevice.requestAccess(for: .video) { ok in
                DispatchQueue.main.async { status = ok ? .authorized : .denied }
            }
        }
    }
}

private struct QRCamera: UIViewControllerRepresentable {
    let onCode: (String) -> Void
    let onUnavailable: () -> Void

    func makeUIViewController(context: Context) -> QRCameraController {
        let c = QRCameraController()
        c.onCode = onCode
        c.onUnavailable = onUnavailable
        return c
    }
    func updateUIViewController(_ controller: QRCameraController, context: Context) {}
}

final class QRCameraController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCode: ((String) -> Void)?
    var onUnavailable: (() -> Void)?
    private let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "agenthub.camera")
    private var preview: AVCaptureVideoPreviewLayer?
    private var ready = false
    private var done = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let device = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) else { return fail() }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return fail() }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        guard output.availableMetadataObjectTypes.contains(.qr) else { return fail() }
        output.metadataObjectTypes = [.qr]
        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        preview = layer
        ready = true
    }

    private func fail() {
        let report = onUnavailable
        DispatchQueue.main.async { report?() }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        guard ready else { return }
        let s = session
        queue.async { if !s.isRunning { s.startRunning() } }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        let s = session
        queue.async { if s.isRunning { s.stopRunning() } }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
        // keep the picture upright when the device is turned
        guard let connection = preview?.connection, connection.isVideoOrientationSupported else { return }
        switch view.window?.windowScene?.interfaceOrientation {
        case .landscapeLeft: connection.videoOrientation = .landscapeLeft
        case .landscapeRight: connection.videoOrientation = .landscapeRight
        case .portraitUpsideDown: connection.videoOrientation = .portraitUpsideDown
        default: connection.videoOrientation = .portrait
        }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !done, let code = metadataObjects.compactMap({ $0 as? AVMetadataMachineReadableCodeObject }).first(where: { $0.type == .qr }), let text = code.stringValue, !text.isEmpty else { return }
        done = true
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        onCode?(text)
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Picking files to send: the system's own picker, so no permission is needed. It hands over copies.
// ---------------------------------------------------------------------------------------------------------------------
struct DocumentPicker: UIViewControllerRepresentable {
    let onPick: ([URL]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onPick: onPick) }

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let c = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
        c.allowsMultipleSelection = true
        c.delegate = context.coordinator
        return c
    }
    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) {}

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let onPick: ([URL]) -> Void
        init(onPick: @escaping ([URL]) -> Void) { self.onPick = onPick }
        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { onPick(urls) }
    }
}
