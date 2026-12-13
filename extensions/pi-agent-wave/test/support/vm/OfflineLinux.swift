import Foundation
import Virtualization

func offlineLinux(kernel: URL, initramfs: URL, input: FileHandle, output: FileHandle) -> VZVirtualMachineConfiguration {
    let loader = VZLinuxBootLoader(kernelURL: kernel)
    loader.initialRamdiskURL = initramfs
    loader.commandLine = "console=hvc0 rdinit=/init panic=-1"
    let serial = VZVirtioConsoleDeviceSerialPortConfiguration()
    serial.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: input, fileHandleForWriting: output)
    let config = VZVirtualMachineConfiguration()
    config.bootLoader = loader
    config.cpuCount = 2
    config.memorySize = 2 << 30
    config.serialPorts = [serial]
    return config
}
