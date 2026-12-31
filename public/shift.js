window.ShiftCheck = (()=>{
  let current;
  function card(state){
    if(!state)return '';
    const target=state.group?'مجموعة الإدارة على تيليجرام':'حساب المدير الخاص على تيليجرام';
    return `<section dir="rtl" lang="ar" style="text-align:right;background:#102b32;color:white;margin:12px 0;padding:16px;border-radius:16px">
      <b style="color:#83efce">تأكيد الهوية</b>
      <p style="font-size:14px;line-height:1.6">يمكنك التوثيق في أي وقت. راجع صورتك وموقعك قبل إرسالهما مع اسمك ومعرّف تيليجرام والوقت إلى ${target}.</p>
      <button type="button" class="btn btn-primary" onclick="ShiftCheck.begin(this)">تأكيد الهوية</button>
      <button type="button" class="btn" style="display:none" onclick="ShiftCheck.cancel()">إلغاء</button>
      <div role="status" style="margin-top:8px"></div>
      <div data-review></div>
    </section>`;
  }
  function release(j){j.stream?.getTracks().forEach(t=>t.stop())}
  function finish(j,text,again=true){
    release(j); if(current!==j)return;
    j.dismiss?.(false);j.review.replaceChildren();
    current=null;j.note.textContent=text;j.cancel.style.display='none';j.btn.disabled=false;j.btn.style.display=again?'':'none';
  }
  function cancel(){
    if(current&&!current.sending)finish(current,'Cancelled. Nothing sent.',true);
  }
  document.addEventListener('visibilitychange',()=>{if(document.hidden)cancel()});
  window.addEventListener('pagehide',cancel);
  window.addEventListener('hashchange',cancel);
  function check(j){if(current!==j||document.hidden||!j.btn.isConnected||window.Telegram?.WebApp?.isActive===false)throw Error()}
  async function begin(btn){
    if(current || !window.confirm('هل توافق على التقاط صورة أمامية واحدة وتحديد موقعك الآن؟ يمكنك مراجعة الصورة والموقع والإلغاء قبل الإرسال.'))return;
    const j=current={btn,review:btn.parentElement.querySelector("[data-review]"),cancel:btn.nextElementSibling,note:btn.parentElement.querySelector('[role=status]')};
    btn.disabled=true;j.cancel.style.display='inline-flex';
    let error='Allow precise location and try again outdoors.';
    try{
      check(j);j.note.textContent='Getting location…';
      const fix=await new Promise((ok,no)=>navigator.geolocation.getCurrentPosition(ok,no,{enableHighAccuracy:true,maximumAge:0,timeout:20000}));
      check(j);
      const c=fix.coords;
      if(!(c.accuracy>0&&c.accuracy<=100))throw Error();
      error='Allow front camera access in Telegram and try again.';
      j.note.textContent='Face the front camera…';
      j.stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{exact:'user'},width:{ideal:1080}}});
      check(j);
      const v=document.createElement('video');v.muted=true;v.playsInline=true;v.srcObject=j.stream;
      await v.play();check(j);j.note.textContent='Taking one photo…';
      await new Promise(done=>setTimeout(done,900));check(j);
      if(v.readyState<2||Math.min(v.videoWidth,v.videoHeight)<240)throw Error();
      error='Location expired. Please try again.';
      if(Date.now()-fix.timestamp>45000)throw Error();
      const cv=document.createElement('canvas'),ratio=Math.min(1,1440/Math.max(v.videoWidth,v.videoHeight));
      const w=cv.width=Math.round(v.videoWidth*ratio),h=Math.round(v.videoHeight*ratio);
      cv.height=h+Math.ceil(w*.19);
      const ctx=cv.getContext('2d');ctx.drawImage(v,0,0,w,h);release(j);
      ctx.fillStyle='#102b32';ctx.fillRect(0,h,w,cv.height-h);ctx.fillStyle='white';ctx.font='bold '+Math.round(w*.044)+'px sans-serif';
      ctx.fillText(new Date().toLocaleString('en-GB',{timeZone:'Asia/Baghdad'})+' Baghdad',w*.04,h+w*.073,w*.92);
      ctx.fillText(c.latitude.toFixed(6)+', '+c.longitude.toFixed(6)+'  ±'+Math.ceil(c.accuracy)+' m',w*.04,h+w*.15,w*.92);
      error='Photo unavailable. Please retry.';
      const image=await new Promise(done=>cv.toBlob(done,'image/jpeg',.85));check(j);
      if(!image||image.size>2097152)throw Error();
      cv.style.cssText='display:block;width:100%;max-width:340px;border-radius:12px;margin:10px auto';
      const send=document.createElement('button');
      send.type='button';send.className='btn btn-primary';
      send.textContent='إرسال الصورة والموقع للإدارة';
      j.review.replaceChildren(cv,send);
      j.note.textContent='راجع الصورة والإحداثيات قبل الإرسال، أو اضغط إلغاء.';
      const agreed=await new Promise(resolve=>{
        j.dismiss=resolve;
        send.onclick=()=>{send.disabled=true;resolve(true)};
      });
      if(!agreed)return;
      check(j);
      if(Date.now()-fix.timestamp>90000){finish(j,'انتهت صلاحية الموقع. أعد المحاولة.');return;}
      j.review.replaceChildren();
      j.sending=true;j.cancel.style.display='none';j.note.textContent='Sending photo and location…';
      error='Delivery unconfirmed. Check with management.';
      const res=await fetch('/api/shift',{method:'POST',headers:{
        'X-Shift-Review':'confirmed-v2','X-Telegram-Init-Data':window.Telegram.WebApp.initData,'Content-Type':'image/jpeg',
        'X-Shift-Lat':String(c.latitude),'X-Shift-Lon':String(c.longitude),'X-Shift-Accuracy':String(c.accuracy)
      },body:image});
      if(res.ok&&(await res.json()).ok)finish(j,'Photo sent for review.');
      else if(res.status===428)finish(j,'Please reopen the updated app.');
      else if(res.status===409)finish(j,'A previous upload is in progress. Try again shortly.');
      else if([400,401,403,413,429,502].includes(res.status))finish(j,'Not sent. Check access or contact management.',true);
      else finish(j,error);
    }catch{finish(j,error)}
    finally{release(j)}
  }
  return {card,begin,cancel};
})();
