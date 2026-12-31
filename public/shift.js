window.ShiftCheck = (()=>{
  let current;
  function card(state){
    if(!state)return '';
    const target=state.group?'the management Telegram group':'the manager’s private Telegram chat';
    const message=state.pending?'Delivery unconfirmed. Check with management.':state.done?'Photo sent today for review.':
      'Optional test. Tapping the button takes one front-camera photo without a preview and sends it with your name, Telegram ID and time to '+target+'. Your location is not collected.';
    return `<section dir="ltr" lang="en" style="text-align:left;background:#102b32;color:white;margin:12px 0;padding:16px;border-radius:16px">
      <b style="color:#83efce">Identity check · Test</b>
      <p style="font-size:14px;line-height:1.5">${message}</p>
      ${state.done?'':'<button type="button" class="btn btn-primary" onclick="ShiftCheck.begin(this)" dir="rtl" lang="ar">تأكيد الهوية</button><button type="button" class="btn" style="display:none" onclick="ShiftCheck.cancel()">Cancel</button><div role="status" style="margin-top:8px"></div>'}
    </section>`;
  }
  function release(j){j.stream?.getTracks().forEach(t=>t.stop())}
  function finish(j,text,again=false){
    release(j); if(current!==j)return;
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
    if(current)return;
    const j=current={btn,cancel:btn.nextElementSibling,note:btn.parentElement.querySelector('[role=status]')};
    btn.disabled=true;j.cancel.style.display='inline-flex';
    let error='Allow front camera access in Telegram and try again.';
    try{
      check(j);j.note.textContent='Face the front camera…';
      j.stream=await navigator.mediaDevices.getUserMedia({audio:false,video:
