import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';

const LOCK_GUARD_EXE_PREFIX = 'lock-guard-';
const MIN_COMPILED_EXE_BYTES = 4096;

const LOCK_GUARD_CSHARP_SOURCE = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;

class AntigravityLockGuard {
  const uint GENERIC_READ = 0x80000000;
  const uint GENERIC_WRITE = 0x40000000;
  const uint DELETE_ACCESS = 0x00010000;
  const uint FILE_SHARE_READ = 0x00000001;
  const uint FILE_SHARE_WRITE = 0x00000002;
  const uint FILE_SHARE_DELETE = 0x00000004;
  const uint CREATE_NEW = 1;
  const uint OPEN_EXISTING = 3;
  const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
  const uint FILE_BEGIN = 0;
  const int FileDispositionInfo = 4;
  const int FileDispositionInfoEx = 21;
  const uint FILE_DISPOSITION_DELETE = 0x00000001;
  const uint FILE_DISPOSITION_POSIX_SEMANTICS = 0x00000002;
  const uint SYNCHRONIZE = 0x00100000;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const uint STILL_ACTIVE = 259;
  const int MAX_LOCK_BYTES = 1024 * 1024;
  static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

  [StructLayout(LayoutKind.Sequential)]
  struct FILE_DISPOSITION_INFO { public byte DeleteFile; }

  [StructLayout(LayoutKind.Sequential)]
  struct FILE_DISPOSITION_INFO_EX { public uint Flags; }

  [StructLayout(LayoutKind.Sequential)]
  struct FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct BY_HANDLE_FILE_INFORMATION {
    public uint FileAttributes;
    public uint CreationTimeLow; public uint CreationTimeHigh;
    public uint LastAccessTimeLow; public uint LastAccessTimeHigh;
    public uint LastWriteTimeLow; public uint LastWriteTimeHigh;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh; public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh; public uint FileIndexLow;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(
    string lpFileName,
    uint dwDesiredAccess,
    uint dwShareMode,
    IntPtr lpSecurityAttributes,
    uint dwCreationDisposition,
    uint dwFlagsAndAttributes,
    IntPtr hTemplateFile
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool ReadFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToRead, out uint lpNumberOfBytesRead, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFilePointerEx(IntPtr hFile, long liDistanceToMove, out long lpNewFilePointer, uint dwMoveMethod);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetEndOfFile(IntPtr hFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool FlushFileBuffers(IntPtr hFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(IntPtr hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(IntPtr hFile, int FileInformationClass, IntPtr lpFileInformation, uint dwBufferSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetProcessTimes(IntPtr hProcess, out FILETIME lpCreationTime, out FILETIME lpExitTime, out FILETIME lpKernelTime, out FILETIME lpUserTime);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

  class HeldLock {
    public IntPtr Handle;
    public long LastWrittenLength;
  }

  static readonly Dictionary<string, HeldLock> Held = new Dictionary<string, HeldLock>();
  static int NextId = 1;

  static ulong CombineU64(uint hi, uint lo) {
    return (((ulong)hi) << 32) | (ulong)lo;
  }

  static long FileTimeToUnixMs(uint hi, uint lo) {
    long ft = (long)CombineU64(hi, lo);
    if (ft <= 0) return 0;
    try {
      DateTime dt = DateTime.FromFileTimeUtc(ft);
      DateTime epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
      return (long)(dt - epoch).TotalMilliseconds;
    } catch {
      return 0;
    }
  }

  static byte[] ReadAllBytesFromHandle(IntPtr hFile) {
    long newPos;
    SetFilePointerEx(hFile, 0, out newPos, FILE_BEGIN);
    using (var ms = new MemoryStream()) {
      byte[] buf = new byte[8192];
      uint read;
      int total = 0;
      while (ReadFile(hFile, buf, (uint)buf.Length, out read, IntPtr.Zero) && read > 0) {
        total += (int)read;
        if (total > MAX_LOCK_BYTES) {
          return null;
        }
        ms.Write(buf, 0, (int)read);
      }
      return ms.ToArray();
    }
  }

  static string ComputeSha256Hex(byte[] bytes) {
    using (var sha = SHA256.Create()) {
      byte[] hash = sha.ComputeHash(bytes);
      var sb = new StringBuilder(hash.Length * 2);
      for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
      return sb.ToString();
    }
  }

  static bool DeleteByHandle(IntPtr hFile, out string method, out int win32Err) {
    IntPtr pEx = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO_EX)));
    try {
      var ex = new FILE_DISPOSITION_INFO_EX { Flags = FILE_DISPOSITION_DELETE | FILE_DISPOSITION_POSIX_SEMANTICS };
      Marshal.StructureToPtr(ex, pEx, false);
      if (SetFileInformationByHandle(hFile, FileDispositionInfoEx, pEx, (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO_EX)))) {
        method = "POSIX_EX";
        win32Err = 0;
        return true;
      }
    } finally {
      Marshal.FreeHGlobal(pEx);
    }

    IntPtr pStd = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO)));
    try {
      var std = new FILE_DISPOSITION_INFO { DeleteFile = 1 };
      Marshal.StructureToPtr(std, pStd, false);
      if (SetFileInformationByHandle(hFile, FileDispositionInfo, pStd, (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO)))) {
        method = "STD";
        win32Err = 0;
        return true;
      }
      method = "FAIL";
      win32Err = Marshal.GetLastWin32Error();
      return false;
    } finally {
      Marshal.FreeHGlobal(pStd);
    }
  }

  static bool WriteExact(IntPtr hFile, byte[] bytes) {
    int offset = 0;
    while (offset < bytes.Length) {
      int chunkLen = bytes.Length - offset;
      byte[] chunk;
      if (offset == 0) {
        chunk = bytes;
      } else {
        chunk = new byte[chunkLen];
        Buffer.BlockCopy(bytes, offset, chunk, 0, chunkLen);
      }
      uint written;
      if (!WriteFile(hFile, chunk, (uint)chunk.Length, out written, IntPtr.Zero)) {
        return false;
      }
      if (written == 0) return false;
      offset += (int)written;
    }
    return true;
  }

  static string DecodeB64Utf8(string b64) {
    if (string.IsNullOrEmpty(b64) || b64 == "-") return "";
    return Encoding.UTF8.GetString(Convert.FromBase64String(b64));
  }

  static bool VerifyStrictFileAcl(string filePath, SecurityIdentifier expectedSid, out string failReason, out int ruleCount) {
    failReason = null;
    ruleCount = 0;
    try {
      if (!File.Exists(filePath)) {
        failReason = "file_missing";
        return false;
      }
      FileSecurity acl = File.GetAccessControl(filePath);
      if (!acl.AreAccessRulesProtected) {
        failReason = "inheritance_not_disabled";
        return false;
      }
      AuthorizationRuleCollection rules = acl.GetAccessRules(true, true, typeof(SecurityIdentifier));
      if (rules == null || rules.Count == 0) {
        failReason = "empty_acl";
        return false;
      }
      foreach (AuthorizationRule ar in rules) {
        FileSystemAccessRule r = ar as FileSystemAccessRule;
        if (r == null) {
          failReason = "unexpected_ace";
          return false;
        }
        if (r.IsInherited) {
          failReason = "inherited_ace_present";
          return false;
        }
        string sidVal = r.IdentityReference != null ? r.IdentityReference.Value : "";
        if (!string.Equals(sidVal, expectedSid.Value, StringComparison.OrdinalIgnoreCase)) {
          failReason = "unexpected_ace";
          return false;
        }
        ruleCount++;
      }
      if (ruleCount == 0) {
        failReason = "empty_acl";
        return false;
      }
      return true;
    } catch (Exception ex) {
      failReason = "acl_readback_failed:" + (ex.GetType().Name);
      return false;
    }
  }

  static string HandleCommand(string line, out bool shouldExit) {
    shouldExit = false;
    string[] parts = line.Split(' ');
    string cmd = parts.Length > 0 ? parts[0] : "";

    if (cmd == "PING") {
      return "OK PONG";
    }

    if (cmd == "CREATE_HOLD" && parts.Length >= 3) {
      string filePath = DecodeB64Utf8(parts[1]);
      byte[] content = Convert.FromBase64String(parts[2]);
      IntPtr h = CreateFileW(
        filePath,
        GENERIC_READ | GENERIC_WRITE | DELETE_ACCESS,
        FILE_SHARE_READ,
        IntPtr.Zero,
        CREATE_NEW,
        FILE_ATTRIBUTE_NORMAL,
        IntPtr.Zero
      );
      if (h == INVALID_HANDLE_VALUE) {
        return "ERR " + Marshal.GetLastWin32Error();
      }
      if (!WriteExact(h, content)) {
        int werr = Marshal.GetLastWin32Error();
        string dm; int de;
        DeleteByHandle(h, out dm, out de);
        CloseHandle(h);
        return "ERR " + werr;
      }
      FlushFileBuffers(h);
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(h, out info)) {
        info = new BY_HANDLE_FILE_INFORMATION();
      }
      string id = "h" + (NextId++);
      Held[id] = new HeldLock { Handle = h, LastWrittenLength = content.Length };
      string ctime = CombineU64(info.CreationTimeHigh, info.CreationTimeLow).ToString();
      string sha = ComputeSha256Hex(content);
      return string.Format("OK {0} {1} {2} {3} {4} {5}", id, info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow, ctime, sha);
    }

    if (cmd == "INSPECT" && parts.Length >= 2) {
      string filePath = DecodeB64Utf8(parts[1]);
      IntPtr h = CreateFileW(
        filePath,
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        IntPtr.Zero
      );
      if (h == INVALID_HANDLE_VALUE) {
        int err = Marshal.GetLastWin32Error();
        if (err == 2 || err == 3) return "ENOENT";
        if (err == 32 || err == 33) return "EBUSY " + err;
        return "ERR " + err;
      }
      try {
        BY_HANDLE_FILE_INFORMATION info;
        if (!GetFileInformationByHandle(h, out info)) {
          return "ERR " + Marshal.GetLastWin32Error();
        }
        byte[] data = ReadAllBytesFromHandle(h);
        if (data == null) return "ERR_TOO_LARGE";
        string sha = ComputeSha256Hex(data);
        string ctime = CombineU64(info.CreationTimeHigh, info.CreationTimeLow).ToString();
        long mtimeMs = FileTimeToUnixMs(info.LastWriteTimeHigh, info.LastWriteTimeLow);
        string b64 = data.Length == 0 ? "-" : Convert.ToBase64String(data);
        return string.Format("OK {0} {1} {2} {3} {4} {5} {6}", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow, ctime, mtimeMs, sha, b64);
      } finally {
        CloseHandle(h);
      }
    }

    if (cmd == "DELETE_IF_MATCH" && parts.Length >= 7) {
      string filePath = DecodeB64Utf8(parts[1]);
      uint expVol = uint.Parse(parts[2]);
      uint expIdxHi = uint.Parse(parts[3]);
      uint expIdxLo = uint.Parse(parts[4]);
      string expCtime = parts[5];
      string expSha = parts[6];
      string delayMarker = parts.Length >= 8 ? DecodeB64Utf8(parts[7]) : "";
      string resumeMarker = parts.Length >= 9 ? DecodeB64Utf8(parts[8]) : "";

      IntPtr h = CreateFileW(
        filePath,
        GENERIC_READ | DELETE_ACCESS,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        IntPtr.Zero
      );
      if (h == INVALID_HANDLE_VALUE) {
        int err = Marshal.GetLastWin32Error();
        if (err == 2 || err == 3) return "ENOENT";
        if (err == 32 || err == 33) return "SHARING_VIOLATION " + err;
        return "ERR " + err;
      }
      try {
        BY_HANDLE_FILE_INFORMATION info;
        if (!GetFileInformationByHandle(h, out info)) {
          return "ERR " + Marshal.GetLastWin32Error();
        }
        string actualCtime = CombineU64(info.CreationTimeHigh, info.CreationTimeLow).ToString();
        if (info.VolumeSerialNumber != expVol || info.FileIndexHigh != expIdxHi || info.FileIndexLow != expIdxLo || actualCtime != expCtime) {
          return "CHANGED";
        }
        byte[] data = ReadAllBytesFromHandle(h);
        if (data == null) return "CHANGED";
        string actualSha = ComputeSha256Hex(data);
        if (!string.Equals(actualSha, expSha, StringComparison.OrdinalIgnoreCase)) {
          return "CHANGED";
        }

        // Optional deterministic test barrier AFTER handle verification and BEFORE DeleteByHandle
        if (!string.IsNullOrEmpty(delayMarker) && !string.IsNullOrEmpty(resumeMarker)) {
          try { File.WriteAllText(delayMarker, "READY", Encoding.UTF8); } catch { }
          long deadline = DateTime.UtcNow.Ticks + TimeSpan.FromSeconds(15).Ticks;
          while (!File.Exists(resumeMarker) && DateTime.UtcNow.Ticks < deadline) {
            Thread.Sleep(10);
          }
        }

        string method;
        int derr;
        if (DeleteByHandle(h, out method, out derr)) {
          return "DELETED " + method;
        }
        // Under NTFS POSIX delete, if a concurrent competitor already unlinked this exact file object
        // while we held h, SetFileInformationByHandle returns ERROR_ACCESS_DENIED (5) or ERROR_FILE_NOT_FOUND (2).
        // The bound file object is already gone from the directory namespace and any new file at filePath is untouched.
        if (derr == 5 || derr == 2 || derr == 3) {
          return "ALREADY_UNLINKED " + derr;
        }
        return "ERR " + derr;
      } finally {
        CloseHandle(h);
      }
    }

    if (cmd == "UPDATE_HOLD" && parts.Length >= 3) {
      string id = parts[1];
      HeldLock hl;
      if (!Held.TryGetValue(id, out hl)) {
        return "NOT_HELD";
      }
      byte[] content = Convert.FromBase64String(parts[2]);
      byte[] toWrite = content;
      if (content.Length < hl.LastWrittenLength) {
        toWrite = new byte[hl.LastWrittenLength];
        Buffer.BlockCopy(content, 0, toWrite, 0, content.Length);
        for (int i = content.Length; i < toWrite.Length; i++) toWrite[i] = 0x20;
      }
      long pos;
      if (!SetFilePointerEx(hl.Handle, 0, out pos, FILE_BEGIN)) {
        return "ERR " + Marshal.GetLastWin32Error();
      }
      if (!WriteExact(hl.Handle, toWrite)) {
        return "ERR " + Marshal.GetLastWin32Error();
      }
      if (toWrite.Length != content.Length) {
        SetFilePointerEx(hl.Handle, content.Length, out pos, FILE_BEGIN);
        SetEndOfFile(hl.Handle);
      }
      FlushFileBuffers(hl.Handle);
      hl.LastWrittenLength = content.Length;
      return "OK";
    }

    if (cmd == "RELEASE_HOLD" && parts.Length >= 2) {
      string id = parts[1];
      HeldLock hl;
      if (!Held.TryGetValue(id, out hl)) {
        return "NOT_HELD " + Held.Count;
      }
      string method;
      int derr;
      bool ok = DeleteByHandle(hl.Handle, out method, out derr);
      CloseHandle(hl.Handle);
      Held.Remove(id);
      if (ok || derr == 5 || derr == 2 || derr == 3) {
        return "OK " + Held.Count + " " + method;
      }
      return "ERR " + derr + " " + Held.Count;
    }

    if (cmd == "PROC_IDENTITY" && parts.Length >= 2) {
      int pid;
      if (!int.TryParse(parts[1], out pid) || pid <= 0) {
        return "DEAD";
      }
      IntPtr hp = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
      if (hp == IntPtr.Zero) {
        int err = Marshal.GetLastWin32Error();
        if (err == 5) return "DENIED";
        return "DEAD";
      }
      try {
        uint exitCode;
        if (!GetExitCodeProcess(hp, out exitCode) || exitCode != STILL_ACTIVE) {
          return "DEAD";
        }
        FILETIME ct, et, kt, ut;
        long ctimeMs = 0;
        if (GetProcessTimes(hp, out ct, out et, out kt, out ut)) {
          ctimeMs = FileTimeToUnixMs(ct.dwHighDateTime, ct.dwLowDateTime);
        }
        var sb = new StringBuilder(1024);
        uint sz = (uint)sb.Capacity;
        string execName = "";
        if (QueryFullProcessImageNameW(hp, 0, sb, ref sz) && sz > 0) {
          try { execName = Path.GetFileNameWithoutExtension(sb.ToString()).ToLowerInvariant(); } catch { execName = ""; }
        }
        string execB64 = string.IsNullOrEmpty(execName) ? "-" : Convert.ToBase64String(Encoding.UTF8.GetBytes(execName));
        return string.Format("OK 1 {0} {1}", ctimeMs, execB64);
      } finally {
        CloseHandle(hp);
      }
    }

    if (cmd == "WRITE_PROTECTED_TOKEN" && parts.Length >= 3) {
      string finalPath = DecodeB64Utf8(parts[1]);
      string tokenText = DecodeB64Utf8(parts[2]);
      if (string.IsNullOrEmpty(finalPath) || tokenText.Length < 32) {
        return "ERR_ACL token_invalid";
      }
      SecurityIdentifier currentUser = WindowsIdentity.GetCurrent().User;
      if (currentUser == null) {
        return "ERR_ACL sid_unavailable";
      }
      string dir = Path.GetDirectoryName(finalPath);
      if (!string.IsNullOrEmpty(dir)) {
        Directory.CreateDirectory(dir);
      }
      string tmpPath = Path.Combine(
        string.IsNullOrEmpty(dir) ? "." : dir,
        ".daemon.token." + Process.GetCurrentProcess().Id + "." + Guid.NewGuid().ToString("N").Substring(0, 12) + ".tmp"
      );
      try {
        using (var emptyFs = new FileStream(tmpPath, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
        }
        FileSecurity fsSec = new FileSecurity();
        fsSec.SetAccessRuleProtection(true, false);
        fsSec.AddAccessRule(new FileSystemAccessRule(
          currentUser,
          FileSystemRights.Read | FileSystemRights.Write | FileSystemRights.Delete | FileSystemRights.Synchronize,
          AccessControlType.Allow
        ));
        File.SetAccessControl(tmpPath, fsSec);

        string preFail;
        int preCount;
        if (!VerifyStrictFileAcl(tmpPath, currentUser, out preFail, out preCount)) {
          try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
          return "ERR_ACL pre_write_" + preFail;
        }

        byte[] tokenBytes = Encoding.UTF8.GetBytes(tokenText);
        using (var writeFs = new FileStream(tmpPath, FileMode.Open, FileAccess.Write, FileShare.None)) {
          writeFs.Write(tokenBytes, 0, tokenBytes.Length);
          writeFs.Flush(true);
        }

        if (File.Exists(finalPath)) {
          try {
            File.Replace(tmpPath, finalPath, null, true);
          } catch {
            File.Delete(finalPath);
            File.Move(tmpPath, finalPath);
          }
        } else {
          File.Move(tmpPath, finalPath);
        }

        string postFail;
        int postCount;
        if (!VerifyStrictFileAcl(finalPath, currentUser, out postFail, out postCount)) {
          try { if (File.Exists(finalPath)) File.Delete(finalPath); } catch { }
          return "ERR_ACL post_rename_" + postFail;
        }
        return string.Format("OK {0} {1}", currentUser.Value, postCount);
      } catch (Exception ex) {
        try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
        return "ERR_ACL " + Convert.ToBase64String(Encoding.UTF8.GetBytes(ex.Message ?? "write_failed"));
      }
    }

    if (cmd == "TOUCH_EVENT" && parts.Length >= 3) {
      string evName = DecodeB64Utf8(parts[1]);
      bool shouldSignal = parts[2] == "1";
      if (string.IsNullOrEmpty(evName)) return "ERR invalid_name";
      try {
        using (var ev = EventWaitHandle.OpenExisting(evName)) {
          if (shouldSignal) {
            ev.Set();
            return "SIGNALED";
          }
          return "EXISTS";
        }
      } catch (WaitHandleCannotBeOpenedException) {
        return "MISSING";
      } catch (Exception ex) {
        return "ERR " + Convert.ToBase64String(Encoding.UTF8.GetBytes(ex.Message ?? "event_error"));
      }
    }

    if (cmd == "SHUTDOWN") {
      if (Held.Count > 0) {
        return "BUSY " + Held.Count;
      }
      shouldExit = true;
      return "OK";
    }

    return "ERR_UNKNOWN_CMD";
  }

  static int Main(string[] args) {
    string pipeName = null;
    int parentPid = 0;
    for (int i = 0; i < args.Length; i++) {
      if (args[i] == "--pipe" && i + 1 < args.Length) pipeName = args[++i];
      else if (args[i] == "--parent" && i + 1 < args.Length) int.TryParse(args[++i], out parentPid);
    }
    if (string.IsNullOrEmpty(pipeName)) return 2;

    if (parentPid > 0) {
      var watcher = new Thread(() => {
        IntPtr hp = OpenProcess(SYNCHRONIZE, false, parentPid);
        if (hp == IntPtr.Zero) {
          // If parent already gone (invalid parameter), exit immediately; if denied, rely on pipe EOF.
          int err = Marshal.GetLastWin32Error();
          if (err == 87) Environment.Exit(0);
          return;
        }
        WaitForSingleObject(hp, 0xFFFFFFFF);
        CloseHandle(hp);
        // Parent process terminated: exit immediately WITHOUT deleting lock files so OS releases handles cleanly.
        Environment.Exit(0);
      });
      watcher.IsBackground = true;
      watcher.Start();
    }

    PipeSecurity ps = new PipeSecurity();
    var currentUser = WindowsIdentity.GetCurrent().User;
    if (currentUser != null) {
      ps.AddAccessRule(new PipeAccessRule(currentUser, PipeAccessRights.FullControl, AccessControlType.Allow));
    }

    using (var server = new NamedPipeServerStream(
      pipeName,
      PipeDirection.InOut,
      1,
      PipeTransmissionMode.Byte,
      PipeOptions.Asynchronous,
      65536,
      65536,
      ps
    )) {
      var ar = server.BeginWaitForConnection(null, null);
      if (!ar.AsyncWaitHandle.WaitOne(15000)) {
        return 3;
      }
      server.EndWaitForConnection(ar);
      using (var reader = new StreamReader(server, new UTF8Encoding(false), false, 8192, true))
      using (var writer = new StreamWriter(server, new UTF8Encoding(false), 8192, true) { AutoFlush = true, NewLine = "\\n" }) {
        string line;
        while ((line = reader.ReadLine()) != null) {
          bool shouldExit;
          string resp;
          try {
            resp = HandleCommand(line, out shouldExit);
          } catch (Exception ex) {
            shouldExit = false;
            resp = "ERR_EX " + Convert.ToBase64String(Encoding.UTF8.GetBytes(ex.Message ?? "error"));
          }
          writer.WriteLine(resp);
          if (shouldExit) break;
        }
      }
    }

    // Close any lingering handles without deleting files on abnormal pipe EOF
    foreach (var kv in Held) {
      try { CloseHandle(kv.Value.Handle); } catch { }
    }
    Held.Clear();
    return 0;
  }
}
`;

const GUARD_SOURCE_HASH12 = crypto.createHash('sha256').update(LOCK_GUARD_CSHARP_SOURCE).digest('hex').slice(0, 12);

function sleepSync(ms) {
  const waitMs = Math.max(1, Math.round(Number(ms) || 1));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      // bounded fallback
    }
  }
}

function findCscExe() {
  const winDir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return null;
}

function isPidAliveFast(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isEphemeralTempPath(p) {
  const norm = path.resolve(p).toLowerCase();
  const sysTmp = path.resolve(os.tmpdir()).toLowerCase();
  if (norm === sysTmp || norm.startsWith(sysTmp + path.sep)) return true;
  if (norm === 'd:\\temp' || norm.startsWith('d:\\temp\\')) return true;
  return false;
}

function resolveGuardCacheDir(lockFile, options = {}) {
  if (options.hostExeCacheDir) return path.resolve(options.hostExeCacheDir);
  const baseDir = options.dataDir ? path.resolve(options.dataDir) : path.resolve(lockFile);
  // For ephemeral temp sandboxes (os.tmpdir() / D:\temp), store the stateless read-only
  // content-hashed binary once in a shared off-C cache so Windows Defender scans it once
  // and temp sandbox teardown (fs.rmSync) never hits transient .exe image-lock EPERM.
  if (isEphemeralTempPath(baseDir)) {
    const offCTemp = 'D:\\temp';
    if (fs.existsSync(offCTemp)) {
      return path.join(offCTemp, 'antigravity-hub-lock-guard-bin');
    }
    return path.join(os.tmpdir(), 'antigravity-hub-lock-guard-bin');
  }
  if (options.dataDir) return path.join(path.resolve(options.dataDir), 'runtime', 'host-bin');
  const norm = path.resolve(lockFile);
  const parts = norm.split(path.sep);
  const monIdx = parts.lastIndexOf('monitor');
  if (monIdx > 0) {
    const inferredDataDir = parts.slice(0, monIdx).join(path.sep);
    if (inferredDataDir) return path.join(inferredDataDir, 'runtime', 'host-bin');
  }
  return path.join(path.dirname(norm), '.lock-guard-bin');
}

const compiledExeCache = new Map(); // cacheDir -> exePath
let cachedCompiledExeBuffer = null;

function atomicInstallExeBuffer(cacheDir, targetExe, buf) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const suffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpExe = path.join(cacheDir, `.${LOCK_GUARD_EXE_PREFIX}${GUARD_SOURCE_HASH12}.${suffix}.exe`);
  try {
    fs.writeFileSync(tmpExe, buf);
    try {
      fs.renameSync(tmpExe, targetExe);
    } catch {
      const existing = fs.statSync(targetExe);
      if (!existing.isFile() || existing.size < MIN_COMPILED_EXE_BYTES) {
        fs.copyFileSync(tmpExe, targetExe);
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    try { if (fs.existsSync(tmpExe)) fs.unlinkSync(tmpExe); } catch { /* ignore */ }
  }
}

export function ensureCompiledLockGuardExeDetailed(lockFile, options = {}) {
  if (process.platform !== 'win32') {
    return { ok: false, exePath: null, reason: 'non_win32', detail: process.platform };
  }
  if (process.env.CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD === '1') {
    return {
      ok: false,
      exePath: null,
      reason: 'win_lock_guard_disabled',
      detail: 'CONTEXT_CACHE_DISABLE_WIN_LOCK_GUARD=1',
    };
  }

  const bypassCache = Boolean(options._disableGuardCache || options._cscExe !== undefined);
  const cacheDir = resolveGuardCacheDir(lockFile, options);
  const targetName = `${LOCK_GUARD_EXE_PREFIX}${GUARD_SOURCE_HASH12}.exe`;
  const targetExe = path.join(cacheDir, targetName);

  if (!bypassCache) {
    const cached = compiledExeCache.get(cacheDir);
    if (cached && cached === targetExe) {
      try {
        const st = fs.statSync(targetExe);
        if (st.isFile() && st.size >= MIN_COMPILED_EXE_BYTES) {
          if (!cachedCompiledExeBuffer) {
            try { cachedCompiledExeBuffer = fs.readFileSync(targetExe); } catch { /* ignore */ }
          }
          return { ok: true, exePath: targetExe, reason: null, detail: null };
        }
      } catch {
        compiledExeCache.delete(cacheDir);
      }
    }

    try {
      const st = fs.statSync(targetExe);
      if (st.isFile() && st.size >= MIN_COMPILED_EXE_BYTES) {
        compiledExeCache.set(cacheDir, targetExe);
        if (!cachedCompiledExeBuffer) {
          try { cachedCompiledExeBuffer = fs.readFileSync(targetExe); } catch { /* ignore */ }
        }
        return { ok: true, exePath: targetExe, reason: null, detail: null };
      }
    } catch {
      // needs install or compile
    }

    // Fast path: reuse in-memory compiled bytes (strictly isolated into this dataDir's cacheDir, 0 csc.exe spawns)
    if (cachedCompiledExeBuffer && cachedCompiledExeBuffer.length >= MIN_COMPILED_EXE_BYTES) {
      if (atomicInstallExeBuffer(cacheDir, targetExe, cachedCompiledExeBuffer)) {
        compiledExeCache.set(cacheDir, targetExe);
        return { ok: true, exePath: targetExe, reason: null, detail: null };
      }
    }
  }

  const cscExe = options._cscExe !== undefined ? options._cscExe : findCscExe();
  if (!cscExe) {
    return {
      ok: false,
      exePath: null,
      reason: 'win_lock_guard_csc_missing',
      detail: 'Microsoft.NET csc.exe not found',
    };
  }

  let tmpCs = null;
  let tmpExe = null;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const suffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    tmpCs = path.join(cacheDir, `.${LOCK_GUARD_EXE_PREFIX}${GUARD_SOURCE_HASH12}.${suffix}.cs`);
    tmpExe = path.join(cacheDir, `.${LOCK_GUARD_EXE_PREFIX}${GUARD_SOURCE_HASH12}.${suffix}.exe`);
    fs.writeFileSync(tmpCs, '\uFEFF' + LOCK_GUARD_CSHARP_SOURCE, 'utf8');

    execFileSync(
      cscExe,
      [
        '/target:exe',
        '/optimize+',
        '/nologo',
        '/utf8output',
        `/out:${tmpExe}`,
        '/r:System.Core.dll',
        tmpCs,
      ],
      {
        windowsHide: true,
        timeout: 15_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    const outStat = fs.statSync(tmpExe);
    if (!outStat.isFile() || outStat.size < MIN_COMPILED_EXE_BYTES) {
      return {
        ok: false,
        exePath: null,
        reason: 'win_lock_guard_compile_failed',
        detail: `invalid compiled output size (${outStat?.size ?? 0}B)`,
      };
    }

    if (!bypassCache) {
      try {
        cachedCompiledExeBuffer = fs.readFileSync(tmpExe);
      } catch {
        // ignore
      }
    }

    try {
      fs.renameSync(tmpExe, targetExe);
      tmpExe = null;
    } catch {
      // Another process may have compiled and renamed simultaneously
      try {
        const existing = fs.statSync(targetExe);
        if (!existing.isFile() || existing.size < MIN_COMPILED_EXE_BYTES) {
          fs.copyFileSync(tmpExe, targetExe);
        }
      } catch {
        fs.copyFileSync(tmpExe, targetExe);
      }
    }

    // Best-effort cleanup of older hash builds without touching running binaries
    try {
      for (const entry of fs.readdirSync(cacheDir)) {
        if (entry.startsWith(LOCK_GUARD_EXE_PREFIX) && entry.endsWith('.exe') && entry !== targetName) {
          try { fs.unlinkSync(path.join(cacheDir, entry)); } catch { /* ignore EBUSY */ }
        }
      }
    } catch {
      // ignore
    }

    if (!bypassCache) {
      compiledExeCache.set(cacheDir, targetExe);
    }
    return { ok: true, exePath: targetExe, reason: null, detail: null };
  } catch (err) {
    return {
      ok: false,
      exePath: null,
      reason: 'win_lock_guard_compile_failed',
      detail: err?.code || err?.message || 'csc_compile_error',
    };
  } finally {
    for (const f of [tmpCs, tmpExe]) {
      if (!f) continue;
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* ignore */ }
    }
  }
}

export function ensureCompiledLockGuardExe(lockFile, options = {}) {
  const res = ensureCompiledLockGuardExeDetailed(lockFile, options);
  return res.ok ? res.exePath : null;
}

class WinLockGuardSession {
  constructor(exePath, options = {}) {
    this.exePath = exePath;
    this.spawnFn = typeof options._spawnGuard === 'function' ? options._spawnGuard : spawn;
    this.connectTimeoutMs = Number.isFinite(Number(options._guardConnectTimeoutMs)) && Number(options._guardConnectTimeoutMs) > 0
      ? Number(options._guardConnectTimeoutMs)
      : 10_000;
    this.maxSpawnAttempts = typeof options._spawnGuard === 'function' ? 1 : 3;
    this.child = null;
    this.pid = null;
    this.fd = null;
    this.heldCount = 0;
    this.closed = false;
    this.shuttingDown = false;
    this.lost = false;
    this.lossInfo = null;
    this.lossListeners = new Set();
    this.lastFailureReason = null;
    this.lastFailureDetail = null;
  }

  _handleUnexpectedExit(info = {}) {
    if (this.shuttingDown || this.lost) return;
    this.lost = true;
    this.lossInfo = {
      reason: info.reason || 'guard_exited',
      guardPid: this.pid,
      exitCode: info.exitCode ?? null,
      signal: info.signal ?? null,
      error: info.error ?? null,
      atMs: Date.now(),
    };
    this.forceClose();
    if (activeSessions.get(this.exePath) === this) {
      activeSessions.delete(this.exePath);
    }
    const listeners = [...this.lossListeners];
    for (const fn of listeners) {
      try {
        fn({ ...this.lossInfo });
      } catch {
        // listener errors must not break notification fan-out
      }
    }
  }

  onGuardLost(fn) {
    if (typeof fn !== 'function') return () => {};
    this.lossListeners.add(fn);
    if (this.lost && this.lossInfo) {
      const snapshot = { ...this.lossInfo };
      queueMicrotask(() => {
        if (this.lossListeners.has(fn)) {
          try { fn(snapshot); } catch { /* ignore */ }
        }
      });
    }
    return () => {
      this.lossListeners.delete(fn);
    };
  }

  checkHealth({ probe = false } = {}) {
    if (this.lost) {
      return { ok: false, reason: this.lossInfo?.reason || 'guard_lost', lossInfo: this.lossInfo };
    }
    if (this.closed || this.fd === null) {
      return { ok: false, reason: 'guard_closed', lossInfo: this.lossInfo };
    }
    if (this.child && this.child.exitCode !== null) {
      this._handleUnexpectedExit({
        reason: 'guard_process_exited',
        exitCode: this.child.exitCode,
        signal: this.child.signalCode || null,
      });
      return { ok: false, reason: this.lossInfo?.reason || 'guard_process_exited', lossInfo: this.lossInfo };
    }
    if (this.pid && !isPidAliveFast(this.pid)) {
      this._handleUnexpectedExit({ reason: 'guard_pid_dead' });
      return { ok: false, reason: 'guard_pid_dead', lossInfo: this.lossInfo };
    }
    if (probe) {
      try {
        const pong = this.sendRaw('PING');
        if (pong !== 'OK PONG') {
          this._handleUnexpectedExit({ reason: 'guard_ping_mismatch', error: pong || 'empty' });
          return { ok: false, reason: 'guard_ping_mismatch', lossInfo: this.lossInfo };
        }
      } catch (err) {
        this._handleUnexpectedExit({ reason: 'guard_ping_failed', error: err?.code || err?.message || 'ping_error' });
        return { ok: false, reason: this.lossInfo?.reason || 'guard_ping_failed', lossInfo: this.lossInfo };
      }
    }
    return { ok: true, guardPid: this.pid };
  }

  connect(timeoutMs = this.connectTimeoutMs) {
    this.lastFailureReason = null;
    this.lastFailureDetail = null;
    for (let spawnAttempt = 0; spawnAttempt < this.maxSpawnAttempts; spawnAttempt++) {
      this.closed = false;
      const pipeName = `AntigravityHubLockGuard_${process.pid}_${crypto.randomBytes(6).toString('hex')}`;
      const pipePath = `\\\\.\\pipe\\${pipeName}`;
      let child;
      try {
        child = this.spawnFn(this.exePath, ['--pipe', pipeName, '--parent', String(process.pid)], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch (spawnErr) {
        this.lastFailureReason = 'win_lock_guard_spawn_failed';
        this.lastFailureDetail = spawnErr?.code || spawnErr?.message || 'spawn_threw';
        if ((spawnErr?.code === 'EBUSY' || spawnErr?.code === 'EACCES') && spawnAttempt < this.maxSpawnAttempts - 1) {
          sleepSync(60);
          continue;
        }
        this.closed = true;
        return false;
      }
      if (!child || typeof child.once !== 'function') {
        this.lastFailureReason = 'win_lock_guard_spawn_failed';
        this.lastFailureDetail = 'spawn_returned_invalid_child';
        this.closed = true;
        return false;
      }
      let spawnFailed = false;
      let spawnErrorDetail = null;
      child.once('error', (err) => {
        spawnFailed = true;
        spawnErrorDetail = err?.code || err?.message || 'child_error';
      });
      child.unref?.();
      this.child = child;
      this.pid = child.pid || null;

      const deadline = Date.now() + timeoutMs;
      let connected = false;
      while (Date.now() < deadline) {
        if (spawnFailed) {
          this.lastFailureReason = 'win_lock_guard_spawn_failed';
          this.lastFailureDetail = spawnErrorDetail || 'child_spawn_error';
          break;
        }
        if (child.exitCode !== null) {
          this.lastFailureReason = 'win_lock_guard_connect_failed';
          this.lastFailureDetail = `guard_exited_before_connect:code=${child.exitCode}`;
          break;
        }
        try {
          this.fd = fs.openSync(pipePath, 'r+');
          const pong = this.sendRaw('PING');
          if (pong === 'OK PONG') {
            connected = true;
            break;
          }
          this.lastFailureReason = 'win_lock_guard_connect_failed';
          this.lastFailureDetail = `unexpected_ping_response:${pong || 'empty'}`;
          this.forceClose();
          break;
        } catch (err) {
          if (err?.code === 'ENOENT' || err?.code === 'EBUSY' || err?.code === 'EAGAIN') {
            sleepSync(5);
            continue;
          }
          this.lastFailureReason = 'win_lock_guard_connect_failed';
          this.lastFailureDetail = err?.code || err?.message || 'pipe_open_error';
          this.forceClose();
          break;
        }
      }
      if (connected) {
        this.lastFailureReason = null;
        this.lastFailureDetail = null;
        child.once('exit', (code, signal) => {
          this._handleUnexpectedExit({
            reason: 'guard_process_exited',
            exitCode: code,
            signal: signal || null,
          });
        });
        child.once('error', (err) => {
          this._handleUnexpectedExit({
            reason: 'guard_process_error',
            error: err?.code || err?.message || 'child_error',
          });
        });
        return true;
      }
      if (!this.lastFailureReason) {
        this.lastFailureReason = 'win_lock_guard_connect_failed';
        this.lastFailureDetail = `connect_timeout_${timeoutMs}ms`;
      }
      this.forceClose();
      try { if (child.exitCode === null) child.kill(); } catch { /* ignore */ }
      if (spawnAttempt < this.maxSpawnAttempts - 1) sleepSync(60);
    }
    this.closed = true;
    return false;
  }

  sendRaw(cmdLine) {
    if (this.closed || this.fd === null) {
      throw new Error('LOCK_GUARD_DISCONNECTED');
    }
    try {
      fs.writeSync(this.fd, `${cmdLine}\n`);
      const buf = Buffer.alloc(8192);
      const chunks = [];
      let foundNl = false;
      while (!foundNl) {
        const n = fs.readSync(this.fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        const slice = Buffer.from(buf.subarray(0, n));
        chunks.push(slice);
        if (slice.includes(0x0a)) {
          foundNl = true;
        }
      }
      if (!foundNl && chunks.length === 0) {
        if (!this.shuttingDown && this.heldCount > 0) {
          this._handleUnexpectedExit({ reason: 'guard_pipe_eof' });
        }
        throw new Error('LOCK_GUARD_PIPE_EOF');
      }
      const text = Buffer.concat(chunks).toString('utf8');
      const nlIdx = text.indexOf('\n');
      return (nlIdx >= 0 ? text.slice(0, nlIdx) : text).replace(/\r$/, '');
    } catch (err) {
      if (!this.shuttingDown && this.heldCount > 0) {
        this._handleUnexpectedExit({
          reason: 'guard_pipe_broken',
          error: err?.code || err?.message || 'pipe_io_error',
        });
      }
      throw err;
    }
  }

  createHold(filePath, contentUtf8) {
    const pB64 = Buffer.from(String(filePath), 'utf8').toString('base64');
    const cB64 = Buffer.from(String(contentUtf8), 'utf8').toString('base64');
    const resp = this.sendRaw(`CREATE_HOLD ${pB64} ${cB64}`);
    const parts = resp.split(' ');
    if (parts[0] === 'OK' && parts.length >= 7) {
      this.heldCount += 1;
      return {
        ok: true,
        id: parts[1],
        volSerial: parts[2],
        fileIndexHi: parts[3],
        fileIndexLo: parts[4],
        creationTimeTicks: parts[5],
        sha256: parts[6],
      };
    }
    const win32Error = parts[0] === 'ERR' && parts[1] ? Number(parts[1]) : null;
    const code = win32Error === 80 || win32Error === 183 ? 'EEXIST' : win32Error === 32 || win32Error === 33 ? 'EBUSY' : `WIN32_${win32Error ?? 'ERR'}`;
    return { ok: false, code, win32Error, raw: resp };
  }

  inspect(filePath) {
    const pB64 = Buffer.from(String(filePath), 'utf8').toString('base64');
    const resp = this.sendRaw(`INSPECT ${pB64}`);
    const parts = resp.split(' ');
    if (parts[0] === 'ENOENT') {
      return { ok: true, exists: false };
    }
    if (parts[0] === 'EBUSY') {
      return { ok: false, exists: true, busy: true, code: 'EBUSY', win32Error: Number(parts[1]) || 32 };
    }
    if (parts[0] === 'OK' && parts.length >= 8) {
      const contentBytes = parts[7] === '-' ? Buffer.alloc(0) : Buffer.from(parts[7], 'base64');
      return {
        ok: true,
        exists: true,
        volSerial: parts[1],
        fileIndexHi: parts[2],
        fileIndexLo: parts[3],
        creationTimeTicks: parts[4],
        mtimeMs: Number(parts[5]) || 0,
        sha256: parts[6],
        rawText: contentBytes.toString('utf8'),
      };
    }
    return { ok: false, exists: true, code: parts[0] || 'INSPECT_ERR', raw: resp };
  }

  deleteIfMatch(filePath, fingerprint, { delayMarker = '', resumeMarker = '' } = {}) {
    const pB64 = Buffer.from(String(filePath), 'utf8').toString('base64');
    const dB64 = delayMarker ? Buffer.from(String(delayMarker), 'utf8').toString('base64') : '-';
    const rB64 = resumeMarker ? Buffer.from(String(resumeMarker), 'utf8').toString('base64') : '-';
    const resp = this.sendRaw(
      `DELETE_IF_MATCH ${pB64} ${fingerprint.volSerial} ${fingerprint.fileIndexHi} ${fingerprint.fileIndexLo} ${fingerprint.creationTimeTicks} ${fingerprint.sha256} ${dB64} ${rB64}`
    );
    const parts = resp.split(' ');
    if (parts[0] === 'DELETED') return { ok: true, status: 'DELETED', method: parts[1] || 'UNKNOWN' };
    if (parts[0] === 'ALREADY_UNLINKED') return { ok: true, status: 'ALREADY_UNLINKED', win32Error: Number(parts[1]) || 0 };
    if (parts[0] === 'ENOENT') return { ok: true, status: 'ENOENT' };
    if (parts[0] === 'CHANGED') return { ok: false, status: 'CHANGED' };
    if (parts[0] === 'SHARING_VIOLATION') return { ok: false, status: 'SHARING_VIOLATION', win32Error: Number(parts[1]) || 32 };
    return { ok: false, status: 'ERR', win32Error: Number(parts[1]) || null, raw: resp };
  }

  updateHold(id, contentUtf8) {
    const cB64 = Buffer.from(String(contentUtf8), 'utf8').toString('base64');
    const resp = this.sendRaw(`UPDATE_HOLD ${id} ${cB64}`);
    if (resp === 'OK') return { ok: true };
    if (resp === 'NOT_HELD') return { ok: false, status: 'NOT_HELD' };
    return { ok: false, status: 'ERR', raw: resp };
  }

  releaseHold(id) {
    const resp = this.sendRaw(`RELEASE_HOLD ${id}`);
    const parts = resp.split(' ');
    if (parts[0] === 'OK') {
      const rem = Number(parts[1]);
      this.heldCount = Number.isFinite(rem) ? rem : Math.max(0, this.heldCount - 1);
      return { ok: true, remainingHeld: this.heldCount, method: parts[2] || 'UNKNOWN' };
    }
    if (parts[0] === 'NOT_HELD') {
      const rem = Number(parts[1]);
      if (Number.isFinite(rem)) this.heldCount = rem;
      return { ok: false, status: 'NOT_HELD', remainingHeld: this.heldCount };
    }
    return { ok: false, status: 'ERR', raw: resp, remainingHeld: this.heldCount };
  }

  queryProcessIdentity(pid) {
    const resp = this.sendRaw(`PROC_IDENTITY ${Math.floor(Number(pid))}`);
    const parts = resp.split(' ');
    if (parts[0] === 'DEAD') {
      return { ok: true, alive: false, creationTimeMs: null, creationTimeIso: null, execName: null };
    }
    if (parts[0] === 'DENIED') {
      return { ok: true, alive: true, creationTimeMs: null, creationTimeIso: null, execName: null, accessDenied: true };
    }
    if (parts[0] === 'OK' && parts[1] === '1') {
      const ms = Number(parts[2]);
      const creationTimeMs = Number.isFinite(ms) && ms > 0 ? ms : null;
      const execName = parts[3] && parts[3] !== '-' ? Buffer.from(parts[3], 'base64').toString('utf8').toLowerCase() : null;
      return {
        ok: true,
        alive: true,
        creationTimeMs,
        creationTimeIso: creationTimeMs ? new Date(creationTimeMs).toISOString() : null,
        execName,
      };
    }
    return { ok: false };
  }

  writeProtectedToken(finalPath, tokenValue) {
    const pB64 = Buffer.from(String(finalPath), 'utf8').toString('base64');
    const tB64 = Buffer.from(String(tokenValue), 'utf8').toString('base64');
    const resp = this.sendRaw(`WRITE_PROTECTED_TOKEN ${pB64} ${tB64}`);
    const parts = resp.split(' ');
    if (parts[0] === 'OK' && parts.length >= 3) {
      return {
        ok: true,
        sid: parts[1],
        ruleCount: Number(parts[2]) || 1,
      };
    }
    if (parts[0] === 'ERR_ACL') {
      return {
        ok: false,
        aclFailed: true,
        reason: parts[1] || 'guard_acl_failed',
        raw: resp,
      };
    }
    return { ok: false, aclFailed: false, reason: parts[0] || 'guard_error', raw: resp };
  }

  touchEvent(eventName, { signal = true } = {}) {
    const eB64 = Buffer.from(String(eventName), 'utf8').toString('base64');
    const resp = this.sendRaw(`TOUCH_EVENT ${eB64} ${signal ? '1' : '0'}`);
    if (resp === 'SIGNALED' || resp === 'EXISTS') {
      return { ok: true, exists: true };
    }
    if (resp === 'MISSING') {
      return { ok: false, exists: false };
    }
    const parts = resp.split(' ');
    let detail = resp;
    if (parts[0] === 'ERR' && parts[1]) {
      try { detail = Buffer.from(parts[1], 'base64').toString('utf8'); } catch {}
    }
    return { ok: false, exists: false, error: detail || 'touch_event_failed' };
  }

  shutdownIfIdle(waitExitTimeoutMs = 1500) {
    if (this.closed) return true;
    if (this.heldCount > 0) return false;
    this.shuttingDown = true;
    try {
      const resp = this.sendRaw('SHUTDOWN');
      if (resp.startsWith('BUSY')) {
        this.shuttingDown = false;
        return false;
      }
    } catch {
      // pipe may already be closed
    }
    this.forceClose();
    if (this.pid) {
      const deadline = Date.now() + waitExitTimeoutMs;
      while (Date.now() < deadline && isPidAliveFast(this.pid)) {
        sleepSync(5);
      }
    }
    return true;
  }

  forceClose() {
    this.closed = true;
    if (this.fd !== null) {
      try { fs.closeSync(this.fd); } catch { /* ignore */ }
      this.fd = null;
    }
  }
}

// Per-exePath active sessions so multiple locks inside the same Node process share 1 guard helper,
// and when the last lock for that exePath is released, the helper shuts down synchronously (0 leftover processes, 0 EBUSY on rmSync).
const activeSessions = new Map(); // exePath -> WinLockGuardSession

export function acquireWinLockGuardSessionDetailed(lockFile, options = {}) {
  const compileRes = ensureCompiledLockGuardExeDetailed(lockFile, options);
  if (!compileRes.ok) {
    return {
      ok: false,
      session: null,
      reason: compileRes.reason,
      detail: compileRes.detail || null,
    };
  }
  const exePath = compileRes.exePath;
  const isolateSession = Boolean(options._spawnGuard || options._disableGuardCache || options._cscExe !== undefined);

  if (!isolateSession) {
    const existing = activeSessions.get(exePath);
    if (existing && !existing.closed && !existing.lost) {
      try {
        if (existing.sendRaw('PING') === 'OK PONG') {
          return { ok: true, session: existing, reason: null, detail: null };
        }
      } catch {
        // stale session; recreate
      }
      existing.forceClose();
      activeSessions.delete(exePath);
    }
  }

  const session = new WinLockGuardSession(exePath, options);
  if (!session.connect()) {
    return {
      ok: false,
      session: null,
      reason: session.lastFailureReason || 'win_lock_guard_connect_failed',
      detail: session.lastFailureDetail || null,
    };
  }
  if (!isolateSession) {
    activeSessions.set(exePath, session);
  }
  return { ok: true, session, reason: null, detail: null };
}

export function acquireWinLockGuardSession(lockFile, options = {}) {
  const res = acquireWinLockGuardSessionDetailed(lockFile, options);
  return res.ok ? res.session : null;
}

export function releaseWinLockGuardSessionIfIdle(session) {
  if (!session) return;
  if (session.heldCount <= 0) {
    const shut = session.shutdownIfIdle();
    if (shut && activeSessions.get(session.exePath) === session) {
      activeSessions.delete(session.exePath);
    }
  }
}

export function getActiveWinLockGuardSession() {
  for (const s of activeSessions.values()) {
    if (!s.closed && !s.lost && s.fd !== null) {
      return s;
    }
  }
  return null;
}

export function getActiveWinLockGuardCount() {
  let count = 0;
  for (const s of activeSessions.values()) {
    if (!s.closed && s.pid && isPidAliveFast(s.pid)) count += 1;
  }
  return count;
}
