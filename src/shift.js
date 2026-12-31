const express = require('express');
const {InputFile} = require('grammy');
const clock = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Baghdad',dateStyle:'short',timeStyle:'medium'});

module.exports = function mountShift(api,bot,dataDir,env=process.env) {
  const chat = (env.SHIFT_CHAT_ID || '').trim();
  const enabled = env.SHIFT_ENABLED==='1' && /^-?[1-9]\d*$/.test(chat) && Number.isSafeInteger(Number(chat));
  function status(user) {
    if (!enabled || user.status==='frozen') return null;
    return {done:false,group:chat.startsWith('-')};
  }
  const busy = new Set();
  api.post('/shift', (req,res,next)=>{
    if(!status(req.user))return res.sendStatus(403);
    if(req.get('X-Shift-Review')!=='confirmed-v2')return res.sendStatus(428);
    next();
  }, express.raw({type:'image/jpeg',limit:'2mb',inflate:false}), async(req,res)=>{
    const id=req.user.id, image=req.body;
    if(busy.has(id))return res.sendStatus(409);
    const values=['Lat','Lon','Accuracy'].map(k=>req.get('X-Shift-'+k));
    const [lat,lon,acc]=values.map(Number);
    if(!values.every(v=>v&&v.trim()&&Number.isFinite(Number(v))) || Math.abs(lat)>90 || Math.abs(lon)>180 || !(acc>0&&acc<=100)
       || !Buffer.isBuffer(image) || image.length<512 || image.readUIntBE(0,3)!==0xffd8ff || image.readUInt16BE(image.length-2)!==0xffd9)
      return res.sendStatus(400);
    busy.add(id);
    const when=clock.format(new Date());
    const point=lat.toFixed(6)+','+lon.toFixed(6);
    const name=String(req.user.full_name || req.user.first_name || 'Staff').replace(/[\r\n\u202a-\u202e\u2066-\u2069]/g,' ').slice(0,100);
    try {
      await bot.api.sendPhoto(Number(chat),new InputFile(image,'shift.jpg'),{
          protect_content:true,
          caption:['IDENTITY REVIEW',name+' · Telegram ID '+id,when+' Baghdad','GPS '+point+' ±'+Math.ceil(acc)+' m','https://www.google.com/maps?q='+point].join('\n')
        });
      res.json({ok:true});
    } catch(e) {
      res.sendStatus(e.error_code ? 502 : 503);
    } finally {
      busy.delete(id);
    }
  });
  return status;
};
