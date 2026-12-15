// TEST ONLY. Compiled solely into a unique OS-temp instrumented executable.
// The test inserts one call after production ImageWorker's token/job/input checks.
// Production Launcher.cs, ImageBroker, capability list, Job limits and cleanup are unchanged.
using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;

partial class Launcher {
 const string BoundaryProjectPath=@"@@PROJECT_PATH@@";
 const int BoundaryLoopbackPort=0; // Replaced only in the temporary fixture copy.
 const string BoundaryPrefix="E6-BOUNDARY-TEST:";
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,out LIMIT value,uint size,IntPtr returned);
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr VirtualAlloc(IntPtr address,UIntPtr size,uint allocation,uint protection);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool VirtualFree(IntPtr address,UIntPtr size,uint freeType);

 static bool ImageBoundaryFixture(byte[] input) {
  // The normal production codec remains reachable for all ordinary PNG/JPEG inputs.
  if(input.Length<8+BoundaryPrefix.Length||Encoding.ASCII.GetString(input,8,BoundaryPrefix.Length)!=BoundaryPrefix)return false;
  string mode=Encoding.ASCII.GetString(input,8+BoundaryPrefix.Length,input.Length-8-BoundaryPrefix.Length);
  if(mode=="hang"){Thread.Sleep(Timeout.Infinite);return true;}
  if(mode=="crash"){TerminateProcess(GetCurrentProcess(),0xe6000001);Thread.Sleep(Timeout.Infinite);return true;}
  if(mode=="overlong"){
   Stream output=Console.OpenStandardOutput();byte[] block=new byte[4096];
   try {for(int count=0;count<ImageBytes+ImageMeta+16+4096;count+=block.Length)output.Write(block,0,block.Length);output.Flush();}catch(IOException){}
   Thread.Sleep(Timeout.Infinite);return true;
  }
  if(mode.StartsWith("body:")){
   int length=Int32.Parse(mode.Substring(5));byte[] metadata=Encoding.UTF8.GetBytes("{\"ok\":true,\"fixture\":\"body-boundary\"}");
   Stream output=Console.OpenStandardOutput();output.Write(ImageMagic,0,8);output.Write(BitConverter.GetBytes(metadata.Length),0,4);output.Write(BitConverter.GetBytes(length),0,4);output.Write(metadata,0,metadata.Length);
   byte[] bytes=new byte[length];output.Write(bytes,0,bytes.Length);output.Flush();return true;
  }
  ImageRequire(mode=="boundaries");
  LIMIT limits;Check(QueryInformationJobObject(IntPtr.Zero,9,out limits,(uint)Marshal.SizeOf(typeof(LIMIT)),IntPtr.Zero),"fixture query actual job");

  // Existing non-sensitive project fixture; no new ACL or source-path broker input.
  SA sa=new SA();sa.size=Marshal.SizeOf(typeof(SA));
  IntPtr file=CreateFile(BoundaryProjectPath,0x80000000,7,ref sa,3,0,IntPtr.Zero);
  bool fileOpened=file!=new IntPtr(-1);int fileError=fileOpened?0:Marshal.GetLastWin32Error();if(fileOpened)CloseHandle(file);

  // A host-owned ephemeral IPv4 loopback listener supplies a positive control.
  bool connected=false;int networkError=0;bool networkTimedOut=false;
  try {using(var client=new TcpClient(AddressFamily.InterNetwork)){
   var attempt=client.BeginConnect(IPAddress.Loopback,BoundaryLoopbackPort,null,null);
   try {if(!attempt.AsyncWaitHandle.WaitOne(1500))networkTimedOut=true;else {client.EndConnect(attempt);connected=true;}}
   finally {attempt.AsyncWaitHandle.Close();}
  }}catch(SocketException e){networkError=e.ErrorCode;}

  // Self executable is already granted RX. Never resume a surprising admitted child.
  SIX startup=new SIX();startup.si.cb=Marshal.SizeOf(typeof(SI));PI child;
  string executable=System.Reflection.Assembly.GetExecutingAssembly().Location;
  bool spawned=CreateProcess(executable,new StringBuilder("\""+executable+"\" --decode-image-worker"),IntPtr.Zero,IntPtr.Zero,false,0x00000004|0x08000000,IntPtr.Zero,Path.GetDirectoryName(executable),ref startup,out child);
  int spawnError=spawned?0:Marshal.GetLastWin32Error();
  if(spawned){TerminateProcess(child.process,125);WaitForSingleObject(child.process,5000);CloseHandle(child.thread);CloseHandle(child.process);}

  // Equivalent commit boundary: a small committed allocation succeeds; a full
  // 256 MiB allocation cannot coexist with CLR baseline under the actual Job cap.
  const uint smallBytes=16u*1024u*1024u,capBytes=256u*1024u*1024u;
  IntPtr small=VirtualAlloc(IntPtr.Zero,new UIntPtr(smallBytes),0x3000,4);int smallError=small==IntPtr.Zero?Marshal.GetLastWin32Error():0;
  if(small!=IntPtr.Zero)for(int offset=0;offset<(int)smallBytes;offset+=4096)Marshal.WriteByte(small,offset,1);
  IntPtr excessive=VirtualAlloc(IntPtr.Zero,new UIntPtr(capBytes),0x3000,4);int memoryError=excessive==IntPtr.Zero?Marshal.GetLastWin32Error():0;
  bool smallFreed=small==IntPtr.Zero||VirtualFree(small,UIntPtr.Zero,0x8000),excessiveFreed=excessive==IntPtr.Zero||VirtualFree(excessive,UIntPtr.Zero,0x8000);
  ImageFrame(Console.OpenStandardOutput(),new {
   ok=true,fixture="instrumented-worker-boundaries",workerPid=System.Diagnostics.Process.GetCurrentProcess().Id,
   jobFlags=limits.basic.flags,maxProcesses=limits.basic.active,maxProcessMemoryBytes=limits.processMemory.ToUInt64(),maxJobMemoryBytes=limits.jobMemory.ToUInt64(),
   projectFileOpened=fileOpened,projectFileError=fileError,networkConnected=connected,networkError=networkError,networkTimedOut=networkTimedOut,
   childSpawned=spawned,childSpawnError=spawnError,smallCommitBytes=smallBytes,smallCommitSucceeded=small!=IntPtr.Zero,smallCommitError=smallError,
   excessiveCommitBytes=capBytes,excessiveCommitSucceeded=excessive!=IntPtr.Zero,excessiveCommitError=memoryError,allocationsFreed=smallFreed&&excessiveFreed
  },new byte[0]);return true;
 }
}
