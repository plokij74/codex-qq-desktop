// E6: the broker never parses image contents. Only the suspended/verified LPAC
// worker receives bytes. Built-in WIC decoder CLSIDs are the entire codec list.
using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Threading;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

partial class Launcher {
 const int ImageBytes=2*1024*1024, ImageMeta=16*1024, ImageTimeout=10000;
 static readonly byte[] ImageMagic=Encoding.ASCII.GetBytes("E6IM0001");
 class ImageDenied:Exception { public string code; public ImageDenied(string value){code=value;} }
 static void ImageRequire(bool value,string code="ATTACHMENT_IMAGE_INVALID"){if(!value)throw new ImageDenied(code);}
 static byte[] ImageExact(Stream stream,int n){byte[] b=new byte[n];int p=0,k;while(p<n){k=stream.Read(b,p,n-p);ImageRequire(k>0);p+=k;}return b;}
 static void ImageFrame(Stream output,object meta,byte[] bytes){byte[] m=Encoding.UTF8.GetBytes(Json.Serialize(meta));ImageRequire(m.Length>0&&m.Length<=ImageMeta&&bytes.Length<=ImageBytes);output.Write(ImageMagic,0,8);byte[] n=BitConverter.GetBytes(m.Length);output.Write(n,0,4);n=BitConverter.GetBytes(bytes.Length);output.Write(n,0,4);output.Write(m,0,m.Length);output.Write(bytes,0,bytes.Length);output.Flush();}
 class ImageOutput {
  public Thread thread;public byte[] bytes;public bool bad;
  public ImageOutput(IntPtr handle,int max){thread=new Thread(delegate(){try{using(var stream=new FileStream(new SafeFileHandle(handle,true),FileAccess.Read,4096,false))using(var memory=new MemoryStream()){byte[] b=new byte[4096];int n;while((n=stream.Read(b,0,b.Length))>0){if(memory.Length+n>max){bad=true;break;}memory.Write(b,0,n);}bytes=memory.ToArray();}}catch{bad=true;}});thread.IsBackground=true;thread.Start();}
 }
 // The journal contains no source bytes or paths. Names alone derive the only
 // private executable/profile that recovery may remove. A per-user mutex and
 // pinned no-reparse objects prevent overlapping cleanup and path redirection.
 static string ImageRuntime(){return Path.Combine(Path.GetTempPath(),"codex-e6-image-runtime");}
 static void ImagePrivateCleanup(string root,string id){
  ImageRequire(System.Text.RegularExpressions.Regex.IsMatch(id,"\\A[a-f0-9]{32}\\z"),"ATTACHMENT_IMAGE_DECODER_UNAVAILABLE");
  string directory=Path.Combine(root,id),file=Path.Combine(directory,"worker.exe"),profile="CodexE6Image."+id;
  IntPtr sid;ImageRequire(DeriveAppContainerSidFromAppContainerName(profile,out sid)==0,"ATTACHMENT_IMAGE_DECODER_UNAVAILABLE");
  try{var identity=new SecurityIdentifier(SidText(sid));if(Directory.Exists(directory)){IntPtr d=Open(directory,true,true);try{ImageRequire((Information(d).attrs&0x400)==0&&String.Equals(Physical(d),directory,StringComparison.OrdinalIgnoreCase));if(File.Exists(file)){IntPtr f=Open(file,true,true);try{ImageRequire((Information(f).attrs&0x400)==0&&Information(f).links==1&&String.Equals(Physical(f),file,StringComparison.OrdinalIgnoreCase));Acl(f,identity,false,false,false);}finally{CloseHandle(f);}}Acl(d,identity,true,false,false);}finally{CloseHandle(d);}File.Delete(file);Directory.Delete(directory,false);}
   int hr=DeleteAppContainerProfile(profile);ImageRequire(hr==0||hr==unchecked((int)0x80070002),"ATTACHMENT_IMAGE_DECODER_UNAVAILABLE");
  }finally{FreeSid(sid);}
 }
 static void ImageRecover(string root){
  int count=0;foreach(string marker in Directory.EnumerateFiles(root,"*.pending")){ImageRequire(++count<=128,"ATTACHMENT_IMAGE_DECODER_UNAVAILABLE");string id=Path.GetFileNameWithoutExtension(marker);using(var locked=new FileStream(marker,FileMode.Open,FileAccess.ReadWrite,FileShare.None)){ImagePrivateCleanup(root,id);}File.Delete(marker);}
 }
 // Only a private executable copy receives RX; source/project/userData paths
 // are neither accepted by the protocol nor granted to the worker.
 static int ImageBroker(bool probe){
  IntPtr sid=IntPtr.Zero,job=IntPtr.Zero,list=IntPtr.Zero,cap=IntPtr.Zero,handles=IntPtr.Zero,lpac=IntPtr.Zero,env=IntPtr.Zero;
  IntPtr inRead=IntPtr.Zero,inWrite=IntPtr.Zero,outRead=IntPtr.Zero,outWrite=IntPtr.Zero,error=IntPtr.Zero,rootPin=IntPtr.Zero;
  PI pi=new PI();ImageOutput output=null;Thread writer=null;byte[] input=null,resultBytes=new byte[0];
  SecurityIdentifier identity=null;var grants=new List<Grant>();string directory="",executable="",code="",runtimeRoot="",runId="",marker="";FileStream markerStream=null;Mutex gate=null;bool verified=false,cleanup=true,gateHeld=false;
  object result=null;string diagnostic="",profile="";bool profileCreated=false;var clock=System.Diagnostics.Stopwatch.StartNew();
  try {
   Stream host=Console.OpenStandardInput();
   // The watchdog also covers a host that never finishes a declared request.
   var watchdog=new Thread(delegate(){Thread.Sleep(ImageTimeout+5000);System.Environment.Exit(124);});watchdog.IsBackground=true;watchdog.Start();
   byte[] frame;
   if(probe){frame=new byte[0];}
   else {
    byte[] h=ImageExact(host,16);for(int i=0;i<8;i++)ImageRequire(h[i]==ImageMagic[i]);
    int metadata=BitConverter.ToInt32(h,8),length=BitConverter.ToInt32(h,12);ImageRequire(metadata==2&&length>0&&length<=ImageBytes);
    byte[] m=ImageExact(host,metadata);ImageRequire(m[0]==123&&m[1]==125);input=ImageExact(host,length);
    // No source name/path/MIME/environment is accepted by the broker.
    frame=new byte[16+2+length];Buffer.BlockCopy(h,0,frame,0,16);frame[16]=123;frame[17]=125;Buffer.BlockCopy(input,0,frame,18,length);
   }
   gate=new Mutex(false,"Local\\CodexE6Image-"+WindowsIdentity.GetCurrent().User.Value);try{gateHeld=gate.WaitOne(0);}catch(AbandonedMutexException){gateHeld=true;}ImageRequire(gateHeld,"ATTACHMENT_IMAGE_DECODER_UNAVAILABLE");
   runtimeRoot=ImageRuntime();Directory.CreateDirectory(runtimeRoot);rootPin=Open(runtimeRoot,false,true);ImageRequire((Information(rootPin).attrs&0x400)==0&&String.Equals(Physical(rootPin),runtimeRoot,StringComparison.OrdinalIgnoreCase),"ATTACHMENT_IMAGE_DECODER_UNAVAILABLE");ImageRecover(runtimeRoot);
   runId=Guid.NewGuid().ToString("N");marker=Path.Combine(runtimeRoot,runId+".pending");markerStream=new FileStream(marker,FileMode.CreateNew,FileAccess.Write,FileShare.None);markerStream.Flush(true);
   profile="CodexE6Image."+runId;int hr=CreateAppContainerProfile(profile,profile,"Isolated image normalization",IntPtr.Zero,0,out sid);ImageRequire(hr==0&&sid!=IntPtr.Zero,"ATTACHMENT_IMAGE_DECODER_UNAVAILABLE");profileCreated=true;identity=new SecurityIdentifier(SidText(sid));
   directory=Path.Combine(runtimeRoot,runId);Directory.CreateDirectory(directory);
   executable=Path.Combine(directory,"worker.exe");File.Copy(System.Reflection.Assembly.GetExecutingAssembly().Location,executable,false);
   foreach(string p in new string[]{directory,executable}){IntPtr pin=Open(p,true,true);grants.Add(new Grant{handle=pin,directory=p==directory});INFO info=Information(pin);ImageRequire((info.attrs&0x400)==0&&(p==directory||info.links==1),"ATTACHMENT_IMAGE_DECODER_UNAVAILABLE");Acl(pin,identity,p==directory,true,false);}
   SA sa=new SA();sa.size=Marshal.SizeOf(typeof(SA));sa.inherit=true;
   Check(CreatePipe(out inRead,out inWrite,ref sa,0),"image input pipe");Check(SetHandleInformation(inWrite,1,0),"image private input");
   Check(CreatePipe(out outRead,out outWrite,ref sa,0),"image output pipe");Check(SetHandleInformation(outRead,1,0),"image private output");
   error=CreateFile("NUL",0x40000000,3,ref sa,3,0,IntPtr.Zero);Check(error!=new IntPtr(-1),"image null stderr");
   IntPtr size=IntPtr.Zero;InitializeProcThreadAttributeList(IntPtr.Zero,3,0,ref size);list=Marshal.AllocHGlobal(size);Check(InitializeProcThreadAttributeList(list,3,0,ref size),"image attributes");
   lpac=Marshal.AllocHGlobal(4);Marshal.WriteInt32(lpac,1);Check(UpdateProcThreadAttribute(list,0,new IntPtr(0x2000f),lpac,new IntPtr(4),IntPtr.Zero,IntPtr.Zero),"image LPAC");
   CAPS capabilities=RuntimeCapabilities(sid);cap=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(CAPS)));Marshal.StructureToPtr(capabilities,cap,false);Check(UpdateProcThreadAttribute(list,0,new IntPtr(0x20009),cap,new IntPtr(Marshal.SizeOf(typeof(CAPS))),IntPtr.Zero,IntPtr.Zero),"image no-network token");
   handles=Marshal.AllocHGlobal(IntPtr.Size*3);Marshal.WriteIntPtr(handles,0,inRead);Marshal.WriteIntPtr(handles,IntPtr.Size,outWrite);Marshal.WriteIntPtr(handles,IntPtr.Size*2,error);Check(UpdateProcThreadAttribute(list,0,new IntPtr(0x20002),handles,new IntPtr(IntPtr.Size*3),IntPtr.Zero,IntPtr.Zero),"image handle whitelist");
   job=CreateJobObject(IntPtr.Zero,null);Check(job!=IntPtr.Zero,"image job");LIMIT limit=new LIMIT();limit.basic.flags=0x2000|0x8|0x100|0x200;limit.basic.active=1;limit.processMemory=new UIntPtr(256u*1024u*1024u);limit.jobMemory=limit.processMemory;Check(SetInformationJobObject(job,9,ref limit,(uint)Marshal.SizeOf(typeof(LIMIT))),"image active1/256MiB job");
   SIX six=new SIX();six.si.cb=Marshal.SizeOf(typeof(SIX));six.attrs=list;six.si.flags=0x100;six.si.input=inRead;six.si.output=outWrite;six.si.error=error;
   env=EnvironmentBlock(new Dictionary<string,object>(),directory);
   Check(CreateProcess(executable,new StringBuilder("\""+executable+"\" --decode-image-worker"+(probe?" --diagnostic":"")),IntPtr.Zero,IntPtr.Zero,true,0x00080000|0x00000004|0x08000000|0x00000400,env,directory,ref six,out pi),"suspended image worker");
   Check(AssignProcessToJobObject(job,pi.process),"image job assignment before decode");TokenCheck(pi.process);verified=true;
   output=new ImageOutput(outRead,ImageBytes+ImageMeta+16);outRead=IntPtr.Zero;
   Check(ResumeThread(pi.thread)!=0xffffffff,"resume verified image worker");
   CloseHandle(inRead);inRead=IntPtr.Zero;CloseHandle(outWrite);outWrite=IntPtr.Zero;CloseHandle(error);error=IntPtr.Zero;
   IntPtr writerHandle=inWrite;inWrite=IntPtr.Zero;writer=new Thread(delegate(){try{using(var stream=new FileStream(new SafeFileHandle(writerHandle,true),FileAccess.Write,4096,false)){if(probe){byte[] h=new byte[16];Buffer.BlockCopy(ImageMagic,0,h,0,8);stream.Write(h,0,h.Length);}else stream.Write(frame,0,frame.Length);}}catch{}});writer.IsBackground=true;writer.Start();
   if(!probe){var cancellation=new Thread(delegate(){try{if(host.ReadByte()>=0)cancel=true;}catch{cancel=true;}});cancellation.IsBackground=true;cancellation.Start();}
   while(WaitForSingleObject(pi.process,20)==258){if(cancel)throw new ImageDenied("ABORTED");if(clock.ElapsedMilliseconds>=ImageTimeout)throw new ImageDenied("ATTACHMENT_IMAGE_DECODE_TIMEOUT");if(output.bad)throw new ImageDenied("ATTACHMENT_IMAGE_INVALID");}
   uint exit;Check(GetExitCodeProcess(pi.process,out exit),"image child exit");if(probe&&exit!=0)diagnostic="workerExit="+exit.ToString("X8");ImageRequire(exit==0,"ATTACHMENT_IMAGE_DECODER_UNAVAILABLE");
   ImageRequire(output.thread.Join(1000)&&!output.bad&&output.bytes!=null,"ATTACHMENT_IMAGE_INVALID");
   using(var stream=new MemoryStream(output.bytes,false)){byte[] h=ImageExact(stream,16);for(int i=0;i<8;i++)ImageRequire(h[i]==ImageMagic[i]);int m=BitConverter.ToInt32(h,8),n=BitConverter.ToInt32(h,12);ImageRequire(m>0&&m<=ImageMeta&&n>=0&&n<=ImageBytes&&output.bytes.Length==16+m+n);result=Json.DeserializeObject(new UTF8Encoding(false,true).GetString(ImageExact(stream,m)));resultBytes=ImageExact(stream,n);}
  } catch(ImageDenied e){code=e.code;}catch(Exception e){code="ATTACHMENT_IMAGE_DECODER_UNAVAILABLE";if(probe)diagnostic=e is System.ComponentModel.Win32Exception?e.Message:e.GetType().Name+":"+e.HResult.ToString("X8");}
  finally {
   if(job!=IntPtr.Zero){TerminateJobObject(job,125);if(pi.process!=IntPtr.Zero&&WaitForSingleObject(pi.process,5000)!=0)cleanup=false;CloseHandle(job);}else if(pi.process!=IntPtr.Zero){TerminateProcess(pi.process,125);WaitForSingleObject(pi.process,5000);}
   if(pi.thread!=IntPtr.Zero)CloseHandle(pi.thread);if(pi.process!=IntPtr.Zero)CloseHandle(pi.process);
   foreach(IntPtr h in new IntPtr[]{inRead,inWrite,outRead,outWrite,error})if(h!=IntPtr.Zero&&h!=new IntPtr(-1))CloseHandle(h);
   if(writer!=null&&!writer.Join(1000))cleanup=false;if(output!=null&&!output.thread.Join(1000))cleanup=false;
   if(list!=IntPtr.Zero){DeleteProcThreadAttributeList(list);Marshal.FreeHGlobal(list);}foreach(IntPtr p in new IntPtr[]{cap,handles,lpac,env})if(p!=IntPtr.Zero)Marshal.FreeHGlobal(p);
   foreach(IntPtr c in capabilityAllocations)LocalFree(c);if(capabilityEntries!=IntPtr.Zero)Marshal.FreeHGlobal(capabilityEntries);
   foreach(Grant grant in grants){try{Acl(grant.handle,identity,grant.directory,false,false);}catch{cleanup=false;}CloseHandle(grant.handle);}
   if(sid!=IntPtr.Zero)FreeSid(sid);
   if(profileCreated){int deleted=DeleteAppContainerProfile(profile);if(deleted!=0){cleanup=false;if(probe)diagnostic+=" profileCleanup="+deleted.ToString("X8");}}
   try{if(executable!=""&&File.Exists(executable))File.Delete(executable);if(directory!=""&&Directory.Exists(directory))Directory.Delete(directory,false);}catch(Exception e){cleanup=false;if(probe)diagnostic+=" privateCleanup="+e.HResult.ToString("X8");}
   if(markerStream!=null){try{markerStream.Dispose();}catch{cleanup=false;}}
    try{if(cleanup&&marker!=""&&File.Exists(marker))File.Delete(marker);}catch{cleanup=false;}
    if(rootPin!=IntPtr.Zero){try{CloseHandle(rootPin);}catch{cleanup=false;}}
    if(gate!=null){try{if(gateHeld)gate.ReleaseMutex();gate.Dispose();}catch{cleanup=false;}}
    if(input!=null)Array.Clear(input,0,input.Length);
  }
  if(!cleanup)code="ATTACHMENT_IMAGE_DECODER_UNAVAILABLE";
  var record=result as IDictionary<string,object>;
  if(code!=""||record==null){record=new Dictionary<string,object>();record["ok"]=false;record["code"]=code!=""?code:"ATTACHMENT_IMAGE_INVALID";resultBytes=new byte[0];}
  if(probe&&diagnostic!="")record["diagnostic"]=diagnostic;
  record["version"]=1;record["type"]="result";record["mode"]="decode-image";record["isolated"]=verified;record["cleanupComplete"]=cleanup;
  ImageFrame(Console.OpenStandardOutput(),record,resultBytes);Array.Clear(resultBytes,0,resultBytes.Length);return cleanup?0:1;
 }

 // COM method declarations preserve the complete vtable prefix; no runtime
 // codec enumeration or filenames are passed to WIC.
 [ComImport,Guid("9EDDE9E7-8DEE-47EA-99DF-E6FAF2ED44BF"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface WicDecoder {
  void QueryCapability(IStream stream,out uint capability);void Initialize(IStream stream,uint cache);void GetContainerFormat(out Guid format);void GetDecoderInfo(out IntPtr info);void CopyPalette(IntPtr palette);void GetMetadataQueryReader(out IntPtr reader);void GetPreview(out IntPtr preview);void GetColorContexts(uint count,IntPtr contexts,out uint actual);void GetThumbnail(out IntPtr thumb);void GetFrameCount(out uint count);void GetFrame(uint index,out WicFrame frame);
 }
 [ComImport,Guid("3B16811B-6A43-4EC9-A813-3D930C13B940"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface WicFrame {
  void GetSize(out uint width,out uint height);void GetPixelFormat(out Guid format);void GetResolution(out double x,out double y);void CopyPalette(IntPtr palette);void CopyPixels(IntPtr rectangle,uint stride,uint length,IntPtr bytes);void GetMetadataQueryReader(out IntPtr reader);void GetColorContexts(uint count,IntPtr contexts,out uint actual);void GetThumbnail(out IntPtr thumb);
 }
 [ComImport,Guid("00000120-A8F2-4877-BA0A-FD2B6645FB94"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface WicSource {
  void GetSize(out uint width,out uint height);void GetPixelFormat(out Guid format);void GetResolution(out double x,out double y);void CopyPalette(IntPtr palette);void CopyPixels(IntPtr rectangle,uint stride,uint length,IntPtr bytes);
 }
 [DllImport("ole32.dll")] static extern int CreateStreamOnHGlobal(IntPtr memory,[MarshalAs(UnmanagedType.Bool)]bool free,out IStream stream);
 [DllImport("windowscodecs.dll")] static extern int WICConvertBitmapSource(ref Guid format,WicFrame source,out WicSource converted);
 [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool answer);
 static int ImageWorker(bool diagnostic){
  string stage="token";bool probe=false;
  byte[] bytes=null,pixels=null;WicDecoder decoder=null;WicFrame frame=null;WicSource converted=null;IStream stream=null;
  try {
   // Independent worker refusal prevents direct invocation as an ordinary codec.
   IntPtr token;Check(OpenProcessToken(GetCurrentProcess(),10,out token),"image token");try{IntPtr p=Marshal.AllocHGlobal(4);try{int returned;Check(GetTokenInformation(token,29,p,4,out returned),"image AppContainer token");ImageRequire(Marshal.ReadInt32(p)==1,"ATTACHMENT_IMAGE_DECODER_UNAVAILABLE");VerifyRestrictedPackageAccess(token);}finally{Marshal.FreeHGlobal(p);}}finally{CloseHandle(token);}
   bool inJob;Check(IsProcessInJob(GetCurrentProcess(),IntPtr.Zero,out inJob),"image worker job");ImageRequire(inJob,"ATTACHMENT_IMAGE_DECODER_UNAVAILABLE");
   Stream input=Console.OpenStandardInput();byte[] h=ImageExact(input,16);for(int i=0;i<8;i++)ImageRequire(h[i]==ImageMagic[i]);int m=BitConverter.ToInt32(h,8),n=BitConverter.ToInt32(h,12);
   if(m==0&&n==0){probe=true;ImageRequire(diagnostic);bytes=ImagePng(new byte[]{255,0,0,255},1,1,1);}
   else {ImageRequire(!diagnostic&&m==2&&n>0&&n<=ImageBytes);byte[] meta=ImageExact(input,m);ImageRequire(meta[0]==123&&meta[1]==125);bytes=ImageExact(input,n);ImageRequire(input.ReadByte()==-1);}
   stage="inspect";ImageHeader header=ImageInspect(bytes);
   stage="codec";
   Guid clsid=new Guid(header.png?"389EA17B-5078-4CDE-B6EF-25C15175C751":"9456A480-E88B-43EA-9E73-0B2D9B71B1CA");decoder=(WicDecoder)Activator.CreateInstance(Type.GetTypeFromCLSID(clsid,true));
   stage="stream";Marshal.ThrowExceptionForHR(CreateStreamOnHGlobal(IntPtr.Zero,true,out stream));stream.Write(bytes,bytes.Length,IntPtr.Zero);stream.Seek(0,0,IntPtr.Zero);decoder.Initialize(stream,0);
   stage="frame";uint count;decoder.GetFrameCount(out count);ImageRequire(count==1);decoder.GetFrame(0,out frame);uint width,height;frame.GetSize(out width,out height);ImageDimensions(width,height);ImageRequire(width==header.width&&height==header.height);
   Guid rgba=new Guid("F5C7AD2D-6A8D-43DD-A7A8-A29935261AE9"); // GUID_WICPixelFormat32bppRGBA
   stage="convert";Marshal.ThrowExceptionForHR(WICConvertBitmapSource(ref rgba,frame,out converted));uint w,h2;converted.GetSize(out w,out h2);ImageRequire(w==width&&h2==height);
   stage="pixels";pixels=new byte[checked((int)(width*height*4))];GCHandle pinned=GCHandle.Alloc(pixels,GCHandleType.Pinned);try{converted.CopyPixels(IntPtr.Zero,width*4,(uint)pixels.Length,pinned.AddrOfPinnedObject());}finally{pinned.Free();}
   stage="encode";byte[] png=ImagePng(pixels,(int)width,(int)height,header.orientation);int ow=header.orientation>=5?(int)height:(int)width,oh=header.orientation>=5?(int)width:(int)height;ImageDimensions((uint)ow,(uint)oh);
   string digest;using(var sha=System.Security.Cryptography.SHA256.Create())digest=BitConverter.ToString(sha.ComputeHash(png)).Replace("-","").ToLowerInvariant();
   if(probe){stage="synthetic:"+BitConverter.ToString(pixels);ImageRequire(ow==1&&oh==1&&pixels[0]==255&&pixels[1]==0&&pixels[2]==0&&pixels[3]==255);ImageFrame(Console.OpenStandardOutput(),new {ok=true,probe=true,backend="windows-wic-lpac-job",networkPolicy="deny-all",maxProcesses=1,maxProcessMemoryBytes=268435456,maxJobMemoryBytes=268435456,maxInputBytes=ImageBytes,maxOutputBytes=ImageBytes,maxMetadataBytes=ImageMeta,timeoutMs=ImageTimeout},new byte[0]);return 0;}
   ImageFrame(Console.OpenStandardOutput(),new {ok=true,width=ow,height=oh,mimeType="image/png",sourceMimeType=header.png?"image/png":"image/jpeg",normalizationVersion=1,digest=digest},png);Array.Clear(png,0,png.Length);return 0;
  }catch(ImageDenied e){ImageFrame(Console.OpenStandardOutput(),new {ok=false,code=e.code,diagnostic=diagnostic?stage:""},new byte[0]);return 0;}catch(Exception e){ImageFrame(Console.OpenStandardOutput(),new {ok=false,code="ATTACHMENT_IMAGE_INVALID",diagnostic=diagnostic?stage+":"+e.GetType().Name+":"+e.HResult.ToString("X8"):""},new byte[0]);return 0;}
  finally{if(pixels!=null)Array.Clear(pixels,0,pixels.Length);if(bytes!=null)Array.Clear(bytes,0,bytes.Length);foreach(object value in new object[]{converted,frame,decoder,stream})if(value!=null&&Marshal.IsComObject(value))Marshal.FinalReleaseComObject(value);}
 }
 class ImageHeader {public bool png;public uint width,height;public int orientation=1;}
 static uint ImageBe(byte[] b,int p){ImageRequire(p>=0&&p<=b.Length-4);return (uint)b[p]<<24|(uint)b[p+1]<<16|(uint)b[p+2]<<8|b[p+3];}
 static uint ImageCrc(byte[] b,int p,int n){uint c=0xffffffff;for(int i=p;i<p+n;i++){c^=b[i];for(int j=0;j<8;j++)c=(c>>1)^((c&1)!=0?0xedb88320u:0);}return ~c;}
 static void ImageDimensions(uint w,uint h){ImageRequire(w>0&&h>0&&w<=4096&&h<=4096&&(ulong)w*h<=4194304,"ATTACHMENT_IMAGE_DIMENSIONS");}
 static ImageHeader ImageInspect(byte[] b){
  var value=new ImageHeader();
  if(b.Length>=8&&ImageBe(b,0)==0x89504e47&&ImageBe(b,4)==0x0d0a1a0a){
   value.png=true;int p=8;bool ihdr=false,idat=false,ended=false,idatEnded=false,exif=false;var seen=new HashSet<string>();
   while(p<b.Length){ImageRequire(p<=b.Length-12);uint n=ImageBe(b,p);ImageRequire(n<=ImageBytes&&n<=(uint)(b.Length-p-12));int size=(int)n;string type=Encoding.ASCII.GetString(b,p+4,4);for(int i=0;i<4;i++)ImageRequire(b[p+4+i]>=65&&b[p+4+i]<=90||b[p+4+i]>=97&&b[p+4+i]<=122);ImageRequire(ImageCrc(b,p+4,size+4)==ImageBe(b,p+8+size));
    ImageRequire(ihdr||type=="IHDR");ImageRequire(type!="acTL"&&type!="fcTL"&&type!="fdAT");
    if(type=="IHDR"){ImageRequire(!ihdr&&size==13);ihdr=true;value.width=ImageBe(b,p+8);value.height=ImageBe(b,p+12);ImageDimensions(value.width,value.height);ImageRequire(b[p+16]==8&&(b[p+17]==0||b[p+17]==2||b[p+17]==4||b[p+17]==6)&&b[p+18]==0&&b[p+19]==0&&b[p+20]==0);}
    else if(type=="IDAT"){ImageRequire(!idatEnded&&size>0);idat=true;}
    else if(type=="IEND"){ImageRequire(idat&&size==0&&p+12==b.Length);ended=true;}
    else {if(idat)idatEnded=true;ImageRequire((b[p+4]&32)!=0||type=="PLTE");if(type=="eXIf"){ImageRequire(!exif&&!idat);exif=true;value.orientation=ImageExif(b,p+8,size);}if(type=="iCCP")throw new ImageDenied("ATTACHMENT_IMAGE_INVALID");if(type=="sRGB"){ImageRequire(!idat&&size==1&&b[p+8]<=3&&seen.Add(type));}if(type=="gAMA"){ImageRequire(!idat&&size==4&&ImageBe(b,p+8)==45455&&seen.Add(type));}if(type=="cHRM"){uint[] expected={31270,32900,64000,33000,30000,60000,15000,6000};ImageRequire(!idat&&size==32&&seen.Add(type));for(int i=0;i<8;i++)ImageRequire(ImageBe(b,p+8+i*4)==expected[i]);}}
    p+=size+12;
   }ImageRequire(ended);return value;
  }
  ImageRequire(b.Length>=4&&b[0]==255&&b[1]==216);int pos=2;bool sof=false,scan=false,done=false,exifSeen=false;
  while(pos<b.Length){ImageRequire(b[pos++]==255);while(pos<b.Length&&b[pos]==255)pos++;ImageRequire(pos<b.Length);int marker=b[pos++];
   if(marker==217){ImageRequire(sof&&scan&&pos==b.Length);done=true;break;}
   ImageRequire(marker!=0&&marker!=216&&marker!=1&&!(marker>=208&&marker<=215));ImageRequire(pos<=b.Length-2);int length=b[pos]*256+b[pos+1];ImageRequire(length>=2&&length<=b.Length-pos);int start=pos+2,end=pos+length;
   if(marker>=192&&marker<=207&&marker!=196&&marker!=200&&marker!=204){ImageRequire((marker==192||marker==194)&&!sof&&length>=8);sof=true;ImageRequire(b[start]==8);value.height=(uint)(b[start+1]*256+b[start+2]);value.width=(uint)(b[start+3]*256+b[start+4]);ImageDimensions(value.width,value.height);int components=b[start+5];ImageRequire((components==1||components==3)&&length==8+components*3);}
   if(marker==225&&end-start>=6&&Encoding.ASCII.GetString(b,start,6)=="Exif\0\0"){ImageRequire(!exifSeen&&!scan);exifSeen=true;value.orientation=ImageExif(b,start+6,end-start-6);}
   if(marker==226){ImageRequire(end-start<4||Encoding.ASCII.GetString(b,start,4)!="MPF\0");ImageRequire(end-start<12||Encoding.ASCII.GetString(b,start,12)!="ICC_PROFILE\0");}
   if(marker==238&&end-start>=5&&Encoding.ASCII.GetString(b,start,5)=="Adobe"){ImageRequire(end-start==12&&(b[start+11]==0||b[start+11]==1));}
   if(marker==220)throw new ImageDenied("ATTACHMENT_IMAGE_INVALID");
   pos=end;if(marker==218){ImageRequire(sof);scan=true;while(pos<b.Length){if(b[pos++]!=255)continue;int boundary=pos-1;while(pos<b.Length&&b[pos]==255)pos++;ImageRequire(pos<b.Length);int next=b[pos];if(next==0||next>=208&&next<=215){pos++;continue;}pos=boundary;break;}}
  }
  ImageRequire(done);return value;
 }
 static int ImageExif(byte[] b,int start,int length){
  ImageRequire(length>=8&&start<=b.Length-length);bool little=b[start]==73&&b[start+1]==73;ImageRequire(little||b[start]==77&&b[start+1]==77);
  Func<int,int> u16=delegate(int offset){ImageRequire(offset>=0&&offset<=length-2);return little?b[start+offset]|b[start+offset+1]<<8:b[start+offset]<<8|b[start+offset+1];};
  Func<int,uint> u32=delegate(int offset){ImageRequire(offset>=0&&offset<=length-4);return little?(uint)u16(offset)|(uint)u16(offset+2)<<16:(uint)u16(offset)<<16|(uint)u16(offset+2);};
  ImageRequire(u16(2)==42);uint raw=u32(4);ImageRequire(raw<=int.MaxValue);int p=(int)raw;int count=u16(p);ImageRequire(count<=(length-p-6)/12);int orientation=1;bool found=false;
  for(int i=0;i<count;i++){int entry=p+2+i*12;if(u16(entry)==274){ImageRequire(!found&&u16(entry+2)==3&&u32(entry+4)==1);orientation=u16(entry+8);ImageRequire(orientation>=1&&orientation<=8);found=true;}}
  // A second IFD is a thumbnail/multi-image; refuse rather than silently select.
  ImageRequire(u32(p+2+count*12)==0);return orientation;
 }
 class ImageBoundedStream:MemoryStream {public override void Write(byte[] b,int p,int n){ImageRequire(Length+n<=ImageBytes,"ATTACHMENT_IMAGE_LIMIT");base.Write(b,p,n);}public override void WriteByte(byte value){ImageRequire(Length<ImageBytes,"ATTACHMENT_IMAGE_LIMIT");base.WriteByte(value);}}
 static void ImageWriteBe(Stream s,uint n){s.WriteByte((byte)(n>>24));s.WriteByte((byte)(n>>16));s.WriteByte((byte)(n>>8));s.WriteByte((byte)n);}
 static void ImageChunk(Stream s,string type,byte[] bytes){ImageWriteBe(s,(uint)bytes.Length);byte[] chunk=new byte[bytes.Length+4];Encoding.ASCII.GetBytes(type,0,4,chunk,0);Buffer.BlockCopy(bytes,0,chunk,4,bytes.Length);s.Write(chunk,0,chunk.Length);ImageWriteBe(s,ImageCrc(chunk,0,chunk.Length));}
 static byte[] ImagePng(byte[] pixels,int width,int height,int orientation){
  int w=orientation>=5?height:width,h=orientation>=5?width:height;ImageDimensions((uint)w,(uint)h);
  using(var compressed=new ImageBoundedStream()){
   compressed.WriteByte(0x78);compressed.WriteByte(0x9c);uint a=1,b=0;
   using(var deflate=new DeflateStream(compressed,CompressionLevel.Optimal,true)){byte[] row=new byte[w*4+1];for(int y=0;y<h;y++){row[0]=0;for(int x=0;x<w;x++){int sx=x,sy=y;switch(orientation){case 2:sx=width-1-x;break;case 3:sx=width-1-x;sy=height-1-y;break;case 4:sy=height-1-y;break;case 5:sx=y;sy=x;break;case 6:sx=y;sy=height-1-x;break;case 7:sx=width-1-y;sy=height-1-x;break;case 8:sx=width-1-y;sy=x;break;}Buffer.BlockCopy(pixels,(sy*width+sx)*4,row,1+x*4,4);}for(int i=0;i<row.Length;i++){a=(a+row[i])%65521;b=(b+a)%65521;}deflate.Write(row,0,row.Length);}Array.Clear(row,0,row.Length);}
   ImageWriteBe(compressed,b<<16|a);
   using(var output=new ImageBoundedStream()){byte[] signature={137,80,78,71,13,10,26,10};output.Write(signature,0,8);byte[] header=new byte[13];using(var hs=new MemoryStream(header)){ImageWriteBe(hs,(uint)w);ImageWriteBe(hs,(uint)h);}header[8]=8;header[9]=6;ImageChunk(output,"IHDR",header);ImageChunk(output,"sRGB",new byte[]{0});ImageChunk(output,"IDAT",compressed.ToArray());ImageChunk(output,"IEND",new byte[0]);return output.ToArray();}
  }
 }
}
