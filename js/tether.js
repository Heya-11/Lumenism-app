"use strict";
/* ================= 카메라 USB 연결 (앱 전용: 안드로이드 크롬의 WebUSB) =================
   카메라에서 셔터를 누르면 찍힌 사진을 받아서 바로 필름 스트립에 넣어요.
   - 소니 α (PC 원격 모드): 소니 PTP 확장(SDIO) 연결 → 'ObjectInMemory'(0xD215) 값을 보고 0xffffc001 객체를 받아요.
   - 그 밖의 카메라: 표준 PTP 'ObjectAdded'(0x4002) 이벤트가 오면 그 사진을 받아요.
   아무것도 누르지 않으면 이 파일은 아무 일도 하지 않아요. */
const TH={dev:null,ifc:null,epIn:0,epOut:0,epInt:0,tid:0,busy:Promise.resolve(),on:false,sony:false,model:'',log:[],got:0,poll:null,auto:true,stopping:false,seen:new Set()};
const PTP={OK:0x2001,OpenSession:0x1002,CloseSession:0x1003,GetDeviceInfo:0x1001,GetObjectInfo:0x1008,GetObject:0x1009,
  SonyConnect:0x9201,SonyExtInfo:0x9202,SonyAllProps:0x9209,EvObjectAdded:0x4002,EvSonyObjectAdded:0xC201,SonyObjInMem:0xD215,SonyHandle:0xffffc001};
const RC_NAME={0x2001:'OK',0x2002:'GeneralError',0x2003:'SessionNotOpen',0x2005:'OperationNotSupported',0x2009:'InvalidObjectHandle',0x200F:'AccessDenied',0x2019:'DeviceBusy',0x201E:'SessionAlreadyOpen'};
function thLog(s){const t=new Date();const line=`${String(t.getHours()).padStart(2,'0')}:${String(t.getMinutes()).padStart(2,'0')}:${String(t.getSeconds()).padStart(2,'0')} ${s}`;
  TH.log.push(line);if(TH.log.length>300)TH.log.shift();const l=$('thLog');if(l&&l.offsetParent){l.textContent=TH.log.slice(-80).join('\n');l.scrollTop=l.scrollHeight;}}
const hex=(n,w=4)=>'0x'+(n>>>0).toString(16).padStart(w,'0');
function thTimeout(p,ms,what){let t;return Promise.race([p,new Promise((_,rej)=>{t=setTimeout(()=>rej(new Error(what+' 시간 초과')),ms);})]).finally(()=>clearTimeout(t));}

/* ---- PTP containers over USB bulk endpoints ---- */
function ptpCmd(code,params){const n=params.length,b=new ArrayBuffer(12+4*n),v=new DataView(b);v.setUint32(0,12+4*n,true);v.setUint16(4,1,true);v.setUint16(6,code,true);v.setUint32(8,TH.tid,true);
  params.forEach((p,i)=>v.setUint32(12+4*i,p>>>0,true));return b;}
async function bulkIn(len,ms){const r=await thTimeout(TH.dev.transferIn(TH.epIn,len),ms||15000,'카메라 응답');if(r.status!=='ok')throw new Error('USB 읽기 실패: '+r.status);return r.data;}
/* one transaction: command → (data in) → response. Transactions never overlap. */
function ptpTx(code,params=[],opt={}){const run=async()=>{if(!TH.dev)throw new Error('연결 안 됨');const tid=TH.tid;
    const w=await TH.dev.transferOut(TH.epOut,ptpCmd(code,params));if(w.status!=='ok')throw new Error('USB 쓰기 실패: '+w.status);
    let data=null,resp=null;
    while(!resp){let d=await bulkIn(opt.chunk||1048576,opt.ms);if(d.byteLength===0)continue;
      const len=d.getUint32(0,true),type=d.getUint16(4,true);
      if(type===2){/* data phase: may span many USB reads */const out=new Uint8Array(len-12);let got=Math.min(d.byteLength,len)-12;out.set(new Uint8Array(d.buffer,d.byteOffset+12,got));
        while(got<len-12){const m=await bulkIn(Math.min(1048576,len-12-got+512),opt.ms);if(m.byteLength===0)continue;const k=Math.min(m.byteLength,len-12-got);out.set(new Uint8Array(m.buffer,m.byteOffset,k),got);got+=k;
          if(opt.progress)opt.progress(got/(len-12));}
        data=out;}
      else if(type===3){const pr=[];for(let o=12;o+4<=Math.min(len,d.byteLength);o+=4)pr.push(d.getUint32(o,true));resp={code:d.getUint16(6,true),params:pr};}
      else throw new Error('알 수 없는 PTP 응답 '+type);}
    TH.tid++;return{code:resp.code,params:resp.params,data};};
  const p=TH.busy.then(run,run);TH.busy=p.catch(()=>{});return p;}
async function ptpOK(code,params,opt){const r=await ptpTx(code,params,opt);if(r.code!==PTP.OK)throw Object.assign(new Error(`${hex(code)} → ${RC_NAME[r.code]||hex(r.code)}`),{rc:r.code});return r;}

/* ---- PTP data parsing ---- */
function rdStr(dv,o){const n=dv.getUint8(o);let s='';for(let i=0;i<n;i++){const c=dv.getUint16(o+1+i*2,true);if(c)s+=String.fromCharCode(c);}return[s,o+1+n*2];}
function rdArr16(dv,o){const n=dv.getUint32(o,true);const a=[];for(let i=0;i<n;i++)a.push(dv.getUint16(o+4+i*2,true));return[a,o+4+n*2];}
function parseDeviceInfo(u8){const dv=new DataView(u8.buffer,u8.byteOffset,u8.byteLength);let o=0;const vendor=dv.getUint32(2,true);o=8;let s;[s,o]=rdStr(dv,o);o+=2;
  let ops,evs,props,cf,imf;[ops,o]=rdArr16(dv,o);[evs,o]=rdArr16(dv,o);[props,o]=rdArr16(dv,o);[cf,o]=rdArr16(dv,o);[imf,o]=rdArr16(dv,o);
  let man,model;[man,o]=rdStr(dv,o);[model,o]=rdStr(dv,o);return{vendor,ext:s,ops,evs,man,model};}
function parseObjectInfo(u8){const dv=new DataView(u8.buffer,u8.byteOffset,u8.byteLength);const fmt=dv.getUint16(4,true),size=dv.getUint32(8,true);const [name]=rdStr(dv,52);
  return{fmt,size,name,w:dv.getUint32(26,true),h:dv.getUint32(30,true)};}
/* Sony 'all ext props' list: [u32 count][u32 0] then entries {u16 code,u16 type,u8 getset,u8 enabled,default,current,u8 form,…} */
const DT_SIZE={1:1,2:1,3:2,4:2,5:4,6:4,7:8,8:8,9:16,10:16};
function sonySkipVal(dv,o,t){if(t===0xFFFF){return o+1+dv.getUint8(o)*2;}if(t&0x4000){const n=dv.getUint32(o,true);return o+4+n*(DT_SIZE[t&0xff]||1);}const s=DT_SIZE[t];if(!s)throw new Error('type '+hex(t));return o+s;}
function sonyReadVal(dv,o,t){const s=DT_SIZE[t];if(s===1)return t===1?dv.getInt8(o):dv.getUint8(o);if(s===2)return t===3?dv.getInt16(o,true):dv.getUint16(o,true);if(s===4)return t===5?dv.getInt32(o,true):dv.getUint32(o,true);return null;}
function sonyFindProp(u8,want){const dv=new DataView(u8.buffer,u8.byteOffset,u8.byteLength);let o=8;const L=u8.byteLength;
  while(o+6<=L){const code=dv.getUint16(o,true),t=dv.getUint16(o+2,true);o+=6;const vo=sonySkipVal(dv,o,t);const cur=vo;o=sonySkipVal(dv,vo,t);
    if(code===want)return sonyReadVal(dv,cur,t);
    const form=dv.getUint8(o);o+=1;
    if(form===1){o=sonySkipVal(dv,o,t);o=sonySkipVal(dv,o,t);o=sonySkipVal(dv,o,t);}
    else if(form===2){let n=dv.getUint16(o,true);o+=2;for(let i=0;i<n;i++)o=sonySkipVal(dv,o,t);
      if(o+2<=L&&dv.getUint16(o,true)<0x200){n=dv.getUint16(o,true);o+=2;for(let i=0;i<n;i++)o=sonySkipVal(dv,o,t);}}}
  return undefined;}

/* ---- connect / disconnect ---- */
async function thOpen(dev){TH.dev=dev;await dev.open();if(dev.configuration===null)await dev.selectConfiguration(1);
  let ifc=null,alt=null;for(const i of dev.configuration.interfaces)for(const a of i.alternates)if(a.interfaceClass===6&&!ifc){ifc=i;alt=a;}
  if(!ifc){for(const i of dev.configuration.interfaces)for(const a of i.alternates)if(a.endpoints.some(e=>e.type==='bulk')&&!ifc){ifc=i;alt=a;}}
  if(!ifc)throw new Error('사진 전송(PTP) 연결을 찾지 못했어요');
  await dev.claimInterface(ifc.interfaceNumber);if(alt.alternateSetting)await dev.selectAlternateInterface(ifc.interfaceNumber,alt.alternateSetting);TH.ifc=ifc.interfaceNumber;
  for(const e of alt.endpoints){if(e.type==='bulk'&&e.direction==='in')TH.epIn=e.endpointNumber;else if(e.type==='bulk'&&e.direction==='out')TH.epOut=e.endpointNumber;else if(e.type==='interrupt'&&e.direction==='in')TH.epInt=e.endpointNumber;}
  thLog(`USB ${hex(dev.vendorId)}:${hex(dev.productId)} ${dev.productName||''} · 인터페이스 ${TH.ifc} (in ${TH.epIn}, out ${TH.epOut}, int ${TH.epInt||'-'})`);
  TH.tid=0;const os=await ptpTx(PTP.OpenSession,[1]);if(os.code!==PTP.OK&&os.code!==0x201E)throw new Error('세션 열기 실패: '+(RC_NAME[os.code]||hex(os.code)));
  const di=parseDeviceInfo((await ptpOK(PTP.GetDeviceInfo,[])).data);TH.model=(di.man+' '+di.model).trim();
  thLog(`카메라: ${TH.model} · 확장 ${hex(di.vendor,2)} ${di.ext} · 명령 ${di.ops.length}개`);
  TH.sony=di.ops.includes(PTP.SonyConnect);
  if(TH.sony){await ptpOK(PTP.SonyConnect,[1,0,0]);await ptpOK(PTP.SonyConnect,[2,0,0]);
    let ok=false;for(let t=0;t<20&&!ok;t++){const r=await ptpTx(PTP.SonyExtInfo,[0x12c,1]);if(r.code===PTP.OK&&r.data&&r.data.byteLength>2){ok=true;thLog('소니 원격 프로토콜 '+hex(new DataView(r.data.buffer,r.data.byteOffset).getUint16(0,true),3));}else await new Promise(r=>setTimeout(r,100));}
    await ptpOK(PTP.SonyConnect,[3,0,0]);thLog('소니 PC 원격 연결 완료');}
  else if(/sony/i.test(di.man))thLog('소니 카메라지만 PC 원격 명령이 없어요 → 카메라의 USB 연결 모드를 [원격 촬영(PC Remote)]으로 바꿔 주세요');}
async function thConnect(pick){if(TH.on)return;if(pick)TH.wanted=true;if(!navigator.usb){toast('이 브라우저에서는 USB 카메라 연결을 쓸 수 없어요');return;}
  let dev=null;try{
    if(pick)dev=await navigator.usb.requestDevice({filters:[{classCode:6},{vendorId:0x054c}]});
    else{const ds=await navigator.usb.getDevices();dev=ds.find(d=>d.vendorId===0x054c)||ds[0];if(!dev)return;}}
  catch(e){if(e&&e.name==='NotFoundError')return;thLog('기기 선택 실패: '+e.message);toast('카메라를 고르지 못했어요');return;}
  thSet('연결 중…');TH.stopping=false;
  try{await thOpen(dev);TH.on=true;TH.got=0;TH.seen.clear();thSet(`연결됨 · ${TH.model||'카메라'}`);toast(`📷 ${TH.model||'카메라'} 연결됨 — 셔터를 누르면 사진이 들어와요`);
    thEvents();thPollLoop();}
  catch(e){console.error(e);thLog('연결 실패: '+e.message);thSet('연결 실패');toast('카메라 연결 실패: '+e.message);await thClose();}}
async function thClose(){TH.on=false;TH.stopping=true;clearTimeout(TH.poll);const d=TH.dev;TH.dev=null;TH.busy=Promise.resolve();
  if(d){try{if(d.opened){try{if(TH.ifc!==null)await d.releaseInterface(TH.ifc);}catch(e){}await d.close();}}catch(e){}}TH.ifc=null;}
async function thDisconnect(){TH.wanted=false;if(TH.dev&&TH.on){try{await thTimeout(ptpTx(PTP.CloseSession,[]),2000,'닫기');}catch(e){}}await thClose();thSet('연결 안 됨');thLog('연결을 끊었어요');}

/* ---- receive pictures ---- */
async function thFetch(handle){const oi=parseObjectInfo((await ptpOK(PTP.GetObjectInfo,[handle])).data);
  if(oi.fmt===0x3001){return false;}/* folder */
  thLog(`받는 중: ${oi.name||'사진'} (${(oi.size/1048576).toFixed(1)}MB, ${hex(oi.fmt)})`);thSet(`받는 중… ${oi.name||''}`);
  const r=await ptpOK(PTP.GetObject,[handle],{ms:30000,progress:f=>thSet(`받는 중… ${Math.round(f*100)}%`)});
  const name=oi.name||`camera_${Date.now()}.${oi.fmt===0xb101?'ARW':'JPG'}`;const type=/\.(jpe?g)$/i.test(name)?'image/jpeg':/\.hei[fc]$/i.test(name)?'image/heif':'';
  const file=new File([r.data],name,{type});TH.got++;thLog(`받음: ${name}`);
  const keep=cur;await addFiles([file]);if(!TH.auto&&keep&&cur!==keep)select(keep);
  if(/\.hei[fc]$/i.test(name))toast('HEIF 사진은 이 기기에서 열리지 않을 수 있어요. 카메라 파일 형식을 JPEG로 해 주세요');
  thSet(`연결됨 · ${TH.model||'카메라'} · ${TH.got}장 받음`);return true;}
async function thSonyCheck(){let v;try{const r=await ptpOK(PTP.SonyAllProps,[],{ms:8000});v=sonyFindProp(r.data,PTP.SonyObjInMem);}catch(e){if(e.rc===undefined)throw e;thLog('속성 읽기 실패: '+e.message);}
  if(v===undefined){/* could not read the property: just try the in-memory handle */try{return await thFetch(PTP.SonyHandle);}catch(e){return false;}}
  if(v>0x8000){await thFetch(PTP.SonyHandle);return true;}return false;}
async function thPollLoop(){if(!TH.on)return;let more=false;
  try{if(TH.sony)more=await thSonyCheck();}
  catch(e){thLog('오류: '+e.message);if(!TH.dev||/USB|시간 초과|disconnected|NetworkError/i.test(e.message)){await thLost();return;}}
  if(TH.on)TH.poll=setTimeout(thPollLoop,more?80:(document.hidden?1500:450));}
/* interrupt endpoint: standard ObjectAdded → download; Sony events just wake the poll */
async function thEvents(){if(!TH.epInt)return;while(TH.on&&TH.dev){let r;try{r=await TH.dev.transferIn(TH.epInt,64);}catch(e){if(TH.on)thLog('이벤트 수신 중단: '+e.message);return;}
  if(r.status==='stall'){try{await TH.dev.clearHalt('in',TH.epInt);}catch(e){}continue;}if(!r.data||r.data.byteLength<12)continue;
  const code=r.data.getUint16(6,true),p1=r.data.byteLength>=16?r.data.getUint32(12,true):0;thLog(`이벤트 ${hex(code)} ${p1?hex(p1,8):''}`);
  if(code===PTP.EvSonyObjectAdded||code===0xC206){clearTimeout(TH.poll);thPollLoop();}
  else if(code===PTP.EvObjectAdded&&!TH.sony&&p1&&!TH.seen.has(p1)){TH.seen.add(p1);try{await thFetch(p1);}catch(e){thLog('받기 실패: '+e.message);}}}}
async function thLost(){if(TH.stopping)return;thLog('카메라 연결이 끊겼어요');toast('📷 카메라 연결이 끊겼어요');await thClose();thSet('연결 끊김 — 다시 연결을 눌러 주세요');}

/* ---- UI (☰ 서랍 맨 위, 앱 전용) ---- */
function thSet(s){const e=$('thStat');if(e)e.textContent=s;const b=$('thBtn');if(b){b.textContent=TH.on?'카메라 연결 끊기':'📷 카메라 USB 연결';b.classList.toggle('on',TH.on);}document.body.classList.toggle('th-on',TH.on);}
function initTether(){if(!navigator.usb||!document.body.classList.contains('m-touch'))return;
  const box=el('div','thbox');box.innerHTML=`<div class="thh">카메라 USB 연결 <span class="thbeta">베타</span></div>
    <button class="btn full" id="thBtn">📷 카메라 USB 연결</button><div class="thstat" id="thStat">연결 안 됨</div>
    <label class="thchk"><input type="checkbox" id="thAuto" checked> 새 사진이 오면 바로 보기</label>
    <details class="thhelp"><summary>소니 α7 IV 설정 방법</summary><ol>
      <li>네트워크 → 스마트폰 연결 기능: <b>끔</b></li>
      <li>네트워크 → 연결/PC 원격 → PC 원격 기능 → PC 원격: <b>켬</b>, 연결 방법: <b>USB</b></li>
      <li>정지 이미지 저장 대상: <b>PC+카메라</b> (카드에도 남아요)</li>
      <li>RAW+JPEG로 찍는다면 RAW+J PC 저장 이미지: <b>JPEG만</b> (빨라요)</li>
      <li>설정 → USB → USB 연결 모드: <b>원격 촬영(PC Remote)</b>, USB 전원 공급: <b>끔</b>(폰 배터리 절약)</li>
      <li>USB-C 케이블로 폰과 연결 → 위 버튼 → 카메라 선택 → 허용</li></ol>
      <p>HEIF 대신 <b>JPEG</b>로 찍어 주세요. RAW만 보내면 내장 미리보기로 열려요.</p></details>
    <details class="thhelp" id="thDiag"><summary>진단 로그</summary><pre id="thLog"></pre><button class="btn sm" id="thCopy">로그 복사</button></details>`;
  const left=$('left'),anchor=left.querySelector('.msens');(anchor||left.firstChild).after(box);
  $('thBtn').onclick=()=>{if(TH.on)thDisconnect();else thConnect(true);};
  $('thAuto').onchange=e=>{TH.auto=e.target.checked;};
  $('thDiag').addEventListener('toggle',()=>{const l=$('thLog');l.textContent=TH.log.slice(-80).join('\n')||'(아직 기록 없음)';l.scrollTop=l.scrollHeight;});
  $('thCopy').onclick=async()=>{try{await navigator.clipboard.writeText(TH.log.join('\n'));toast('로그를 복사했어요');}catch(e){toast('복사하지 못했어요');}};
  navigator.usb.addEventListener('disconnect',e=>{if(TH.dev&&e.device===TH.dev)thLost();});
  navigator.usb.addEventListener('connect',e=>{if(!TH.on&&TH.wanted)setTimeout(()=>thConnect(false),800);});}
