import Foundation
import Virtualization
final class Observer: NSObject, VZVirtualMachineDelegate {
    func guestDidStop(_ virtualMachine: VZVirtualMachine) {
        print("VZ_STOPPED", virtualMachine.state == .stopped)
        exit(virtualMachine.state == .stopped ? 0 : 1)
    }
    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
        print(error); exit(1)
    }
}
let base = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let input = Pipe(), output = Pipe()
let config = offlineLinux(kernel: base.appendingPathComponent("Image"), initramfs: base.appendingPathComponent("ram.cpio"), input: input.fileHandleForReading, output: output.fileHandleForWriting)
let online = CommandLine.arguments.dropFirst().elementsEqual(["--nat"])
if online {
    let nic = VZVirtioNetworkDeviceConfiguration()
    nic.attachment = VZNATNetworkDeviceAttachment()
    config.networkDevices = [nic]
}
try config.validate()
let observer = Observer()
let vm = VZVirtualMachine(configuration: config)
vm.delegate = observer
output.fileHandleForReading.readabilityHandler = { handle in
    FileHandle.standardError.write(handle.availableData)
}
vm.start { result in if case .failure(let error) = result { print(error); exit(1) } }
DispatchQueue.main.asyncAfter(deadline: .now() + (online ? 150 : 30)) { print("timeout"); exit(2) }
dispatchMain()
