// Определяет физический диск и наличие задержки позиционирования. Нулевые
// права чтения и записи данных, только запрос свойств локального тома.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

static class VolumeInfo {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetVolumePathName(string path, StringBuilder root, int size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern uint GetDriveType(string root);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetVolumeNameForVolumeMountPoint(string root, StringBuilder volume, int size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
                                            uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")]
    static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] input, int length,
                                       byte[] output, int capacity, out int returned, IntPtr overlapped);

    static string Describe(string volume) {
        using (var h = CreateFile(volume.TrimEnd('\\'), 0, 7, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
            var bytes = new byte[128];
            int n;
            // IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS. Составные тома не ускоряем.
            if (h.IsInvalid || !DeviceIoControl(h, 0x560000, null, 0, bytes, bytes.Length, out n, IntPtr.Zero)
                || n < 32 || BitConverter.ToUInt32(bytes, 0) != 1) return "-";
            uint disk = BitConverter.ToUInt32(bytes, 8);
            // IOCTL_STORAGE_QUERY_PROPERTY, StorageDeviceSeekPenaltyProperty.
            var query = new byte[12];
            query[0] = 7;
            bool known = DeviceIoControl(h, 0x2d1400, query, query.Length, bytes, bytes.Length, out n, IntPtr.Zero)
                && n >= 9 && BitConverter.ToUInt32(bytes, 4) >= 9 && BitConverter.ToUInt32(bytes, 4) <= n;
            return disk + " " + (known && bytes[8] == 0 ? "fast" : known && bytes[8] == 1 ? "slow" : "unknown");
        }
    }

    static void Main() {
        Console.InputEncoding = new UTF8Encoding(false);
        var known = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var root = new StringBuilder(32768);
        var volume = new StringBuilder(128);
        string path;
        while ((path = Console.ReadLine()) != null) {
            string answer = "-";
            if (GetVolumePathName(path, root, root.Capacity)) {
                string mount = root.ToString();
                uint type = GetDriveType(mount);
                if ((type == 2 || type == 3) && GetVolumeNameForVolumeMountPoint(mount, volume, volume.Capacity)) {
                    string key = volume.ToString();
                    if (!known.TryGetValue(key, out answer)) known[key] = answer = Describe(key);
                }
            }
            Console.WriteLine(answer);
        }
    }
}
