// Configuration rehearsal only. Never boot a fixture or attach a real terminal.
import Foundation
import Virtualization

let fixture = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let input = Pipe()
let output = Pipe()
let config = offlineLinux(kernel: fixture.appendingPathComponent("kernel"),
                          initramfs: fixture.appendingPathComponent("initramfs"),
                          input: input.fileHandleForReading, output: output.fileHandleForWriting)
precondition(config.networkDevices.isEmpty && config.directorySharingDevices.isEmpty)
precondition(config.storageDevices.isEmpty && config.socketDevices.isEmpty)
precondition(config.consoleDevices.isEmpty && config.serialPorts.count == 1)
precondition(config.cpuCount == 2 && config.memorySize == 2 << 30)
precondition(config.bootLoader is VZLinuxBootLoader)
try config.validate()
print("PASS: native Linux configuration validated without boot")
