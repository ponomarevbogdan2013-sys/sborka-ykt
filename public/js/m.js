// ===== Кабинет мастера — клиент (вызовы по контракту /api/master/*) =====
let CATS=[{code:'furniture',title:'Сборка мебели'}];   // заменяется списком из /api/categories (service_categories)
const NEED_CAT='Отметьте хотя бы одно направление';
const fmt=n=>Number(n).toLocaleString('ru-RU')+' ₽';
const numOnly=s=>parseInt(String(s).replace(/\D/g,''),10)||0;
const $=s=>document.querySelector(s);
const state={me:null,cats:new Set(),flags:{has_tools:false,has_car:false},self:'none',offerOrder:null};

// ---- API ----
async function api(path,opts={}){
  const r=await fetch('/api'+path,{credentials:'include',...opts});
  if(r.status===401){showView('auth');mTabs.hidden=true;throw new Error('auth');}
  const ct=r.headers.get('content-type')||'';
  const data=ct.includes('json')?await r.json():await r.text();
  if(!r.ok)throw new Error((data&&data.error)||'Ошибка сервера');
  return data;
}
function jpost(path,body){return api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});}
function jput(path,body){return api(path,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});}
function err(id,msg){const e=$('#'+id);if(!msg){e.hidden=true;return;}e.textContent=msg;e.hidden=false;}
// Текст от клиента (комментарий, адрес, имя…) попадает на страницу мастера — всегда экранируем.
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// Телефон для показа («+7 900 123-45-67») и для ссылки «Позвонить» (tel:+79001234567)
const phoneFmt=p=>{const d=String(p||'').replace(/\D/g,'');const n=(d.length===11&&(d[0]==='7'||d[0]==='8'))?d.slice(1):(d.length===10?d:null);return n?'+7 '+n.slice(0,3)+' '+n.slice(3,6)+'-'+n.slice(6,8)+'-'+n.slice(8):String(p||'');};
const telHref=p=>{const d=String(p||'').replace(/\D/g,'');if(d.length===11&&(d[0]==='7'||d[0]==='8'))return 'tel:+7'+d.slice(1);if(d.length===10)return 'tel:+7'+d;return 'tel:'+String(p||'').replace(/[^\d+]/g,'');};

// ---- Фото клиента: миниатюры (готовые .portfolio/.pf) и просмотр на весь экран ----
// Ссылки ведут на защищённый /api/master/orders/:id/photos/:n — файлы лежат в закрытой папке.
function photoTiles(box,urls){
  box.innerHTML=urls.map((u,i)=>`<div class="pf" data-i="${i}" role="button" aria-label="Фото ${i+1}" style="background-image:url('${u}');background-size:cover;background-position:center;cursor:pointer"></div>`).join('');
  box.querySelectorAll('[data-i]').forEach(t=>{t.onclick=()=>openViewer(urls,+t.dataset.i);});
}
function openViewer(urls,start){
  if(!urls||!urls.length)return;
  let i=Math.min(Math.max(start||0,0),urls.length-1);
  const many=urls.length>1;
  const nav='position:absolute;top:50%;transform:translateY(-50%);width:52px;height:96px;border:0;background:transparent;color:#fff;font-size:38px;cursor:pointer;';
  const ov=document.createElement('div');
  ov.className='modal';
  ov.style.cssText='background:rgba(20,35,58,.95);padding:0;z-index:80';
  ov.innerHTML='<img alt="" style="max-width:100%;max-height:100vh;object-fit:contain;display:block">'
    +'<div class="vcap" style="position:absolute;top:16px;left:16px;color:#fff;font-size:13px;font-weight:700"></div>'
    +'<button type="button" class="vx" aria-label="Закрыть" style="position:absolute;top:4px;right:4px;width:52px;height:52px;border:0;background:transparent;color:#fff;font-size:26px;cursor:pointer">✕</button>'
    +(many?`<button type="button" class="vp" aria-label="Предыдущее фото" style="${nav}left:0">‹</button><button type="button" class="vn" aria-label="Следующее фото" style="${nav}right:0">›</button>`:'');
  const img=ov.querySelector('img'),cap=ov.querySelector('.vcap');
  function show(){
    cap.textContent=(many?(i+1)+' / '+urls.length:'');
    img.style.visibility='visible';
    img.src=urls[i];
  }
  img.onerror=()=>{img.style.visibility='hidden';cap.textContent='Фото недоступно'+(many?' · '+(i+1)+' / '+urls.length:'');};
  function step(d){i=(i+d+urls.length)%urls.length;show();}
  function close(){document.removeEventListener('keydown',onKey);ov.remove();}
  function onKey(e){if(e.key==='Escape')close();else if(many&&e.key==='ArrowLeft')step(-1);else if(many&&e.key==='ArrowRight')step(1);}
  ov.querySelector('.vx').onclick=close;
  if(many){ov.querySelector('.vp').onclick=()=>step(-1);ov.querySelector('.vn').onclick=()=>step(1);}
  ov.onclick=e=>{if(e.target===ov)close();};
  let x0=null;
  ov.addEventListener('touchstart',e=>{x0=e.touches.length===1?e.touches[0].clientX:null;},{passive:true});
  ov.addEventListener('touchend',e=>{
    if(x0==null||!many)return;
    const dx=e.changedTouches[0].clientX-x0;x0=null;
    if(Math.abs(dx)>50)step(dx<0?1:-1);
  });
  document.addEventListener('keydown',onKey);
  document.body.appendChild(ov);
  show();
}

// ---- Навигация ----
const mTabs=$('#mTabs');
function showCabinetStart(){
  if(/^\/m\/deals\/?$/.test(location.pathname)){
    showView('deals');loadDeals();
  }else{
    showView('feed');loadFeed();
  }
}
function showView(v){
  document.querySelectorAll('[data-mv]').forEach(x=>x.classList.toggle('on',x.dataset.mv===v));
  $('.screen').scrollTop=0;
  const inCab=['feed','deals','profile'].includes(v);
  mTabs.hidden=!inCab;
  if(inCab)document.querySelectorAll('#mTabs button').forEach(b=>b.classList.toggle('on',b.dataset.tab===v));
}
document.querySelectorAll('#mTabs button').forEach(b=>b.onclick=()=>{
  const t=b.dataset.tab;showView(t);
  if(t==='feed')loadFeed();if(t==='deals')loadDeals();
});

// ---- Переключатель «Вход / Регистрация» (показывается только когда есть ссылка-приглашение —
// т.е. известен join-код или invite-токен, иначе регистрироваться не по чему) ----
function setAuthTab(tab){
  err('authErr','');err('acErr','');
  showView(tab==='register'?'activate':'auth');
  document.querySelectorAll('[data-authtab]').forEach(c=>c.classList.toggle('on',c.dataset.authtab===tab));
}
document.querySelectorAll('[data-authtab]').forEach(c=>c.onclick=()=>setAuthTab(c.dataset.authtab));

// ---- Старт: инвайт / сессия / вход ----
(async function init(){
  await loadCats();
  const p=new URLSearchParams(location.search);
  const invite=p.get('invite');
  const join=p.get('join');
  const reset=new URLSearchParams(location.hash.slice(1)).get('reset')||p.get('reset');
  if(reset){
    // Ссылка-сброс от владельца не живёт, пока мастер уже вошёл по старому паролю —
    // если сессия ещё жива, просто ведём в кабинет, ничего не трогая.
    try{const me=await api('/master/me');onMe(me);history.replaceState({},'', '/m');showView('feed');loadFeed();return;}
    catch(e){/* сессии нет — показываем форму сброса */}
    showPasswordForm(reset);return;
  }
  if(invite||join){
    // Ссылку могли открыть повторно после того, как мастер уже активировался и вошёл —
    // тогда сессия ещё жива, и его нужно вести в кабинет, а не снова на регистрацию.
    try{
      const me=await api('/master/me');
      onMe(me);history.replaceState({},'', '/m');showView('feed');loadFeed();return;
    }catch(e){/* сессии нет — продолжаем как обычно, ниже */}
  }
  if(invite){
    state.invite=invite;
    document.querySelectorAll('.authtabbar').forEach(t=>t.hidden=false);
    setAuthTab('register');return;
  }
  if(join){
    state.join=join;
    $('#acLead').textContent='Регистрация мастера в Доме Мастеров. Укажите имя, телефон и задайте пароль — потом заполним анкету.';
    $('#acNameWrap').hidden=false;$('#acPhoneWrap').hidden=false;
    document.querySelectorAll('.authtabbar').forEach(t=>t.hidden=false);
    setAuthTab('register');return;
  }
  try{const me=await api('/master/me');onMe(me);showCabinetStart();}
  catch(e){showView('auth');}
})();

// ---- Вход ----
$('#loginBtn').onclick=async()=>{
  err('authErr','');
  try{
    await jpost('/master/login',{phone:$('#a_phone').value.trim(),password:$('#a_pass').value});
    const me=await api('/master/me');onMe(me);showCabinetStart();
  }catch(e){err('authErr',e.message==='auth'?'Неверный телефон или пароль':e.message);}
};
$('#forgotPassword').ontoggle=()=>{
  const phone=$('#forgotPhone');
  if($('#forgotPassword').open&&!phone.value)phone.value=$('#a_phone').value;
};
$('#forgotForm').onsubmit=async e=>{
  e.preventDefault();
  const send=$('#forgotSend'), status=$('#forgotStatus');
  if(send.disabled)return;
  send.disabled=true;status.hidden=true;
  err('forgotErr','');
  try{
    await jpost('/master/password-recovery',{phone:$('#forgotPhone').value.trim()});
    status.textContent='Если номер зарегистрирован, ссылка придёт в WhatsApp или MAX. Если сообщения нет, свяжитесь с администратором.';
    status.hidden=false;
  }catch(e){err('forgotErr',e.message);}
  finally{send.disabled=false;}
};

// ---- Активация по инвайту ----
$('#activateBtn').onclick=async()=>{
  err('acErr','');
  const p1=$('#ac_pass').value,p2=$('#ac_pass2').value;
  if(p1.length<6)return err('acErr','Пароль минимум 6 символов');
  if(p1!==p2)return err('acErr','Пароли не совпадают');
  if(!state.cats.size)return err('acErr',NEED_CAT);
  try{
    if(state.join){
      const name=$('#ac_name').value.trim(),phone=$('#ac_phone').value.trim();
      if(name.length<2)return err('acErr','Укажите имя');
      if(!phone)return err('acErr','Укажите телефон');
      await jpost('/master/register',{join_code:state.join,name,phone,password:p1,categories:[...state.cats]});
    }else await jpost('/master/activate',{invite_token:state.invite,password:p1,categories:[...state.cats]});
    const me=await api('/master/me');onMe(me);
    history.replaceState({},'', '/m');
    showView('profile');
  }catch(e){
    // Ссылка уже была использована раньше (инвайт погашен / номер уже зарегистрирован) —
    // это не ошибка ввода, а «вы тут уже были»: ведём на вход вместо мёртвой формы.
    const msg=e.message||'';
    if(/недействительно|использовано|уже зарегистрирован/.test(msg)){
      history.replaceState({},'', '/m');
      if($('#ac_phone')&&$('#ac_phone').value.trim())$('#a_phone').value=$('#ac_phone').value.trim();
      setAuthTab('login');
      err('authErr',msg+' Войдите по номеру телефона и паролю, которые уже задали.');
      return;
    }
    err('acErr',msg);
  }
};

// ---- Новый пароль из анкеты или по ссылке администратора ----
function showPasswordForm(token=null){
  state.reset=token;
  $('#resetForm').reset();
  err('rsErr','');
  $('#passwordStatus').hidden=true;
  $('#resetBack').textContent=token?'Вернуться ко входу':'Назад в анкету';
  showView('reset');
}
$('#changePasswordBtn').onclick=()=>showPasswordForm();
$('#resetBack').onclick=()=>{
  $('#resetForm').reset();
  if(state.reset){
    state.reset=null;
    history.replaceState({},'', '/m');
    showView('auth');
  }else showView('profile');
};
$('#resetForm').onsubmit=async e=>{
  e.preventDefault();
  const save=$('#resetBtn'),back=$('#resetBack');
  if(save.disabled)return;
  save.disabled=true;back.disabled=true;
  err('rsErr','');
  const password=$('#rs_pass').value;
  const token=state.reset;
  try{
    if(token){
      await jpost('/master/reset-password',{reset_token:token,password});
      state.reset=null;
      history.replaceState({},'', '/m');
      const me=await api('/master/me');onMe(me);
      showCabinetStart();
    }else{
      await jput('/master/password',{password});
      const status=$('#passwordStatus');
      status.textContent='Пароль изменён';
      status.hidden=false;
      showView('profile');
    }
  }catch(e){
    if(e.message==='auth')err('authErr','Войдите в кабинет мастера заново');
    else err('rsErr',e.message);
  }finally{
    $('#resetForm').reset();
    save.disabled=false;back.disabled=false;
  }
};

// ---- Профиль ----
function refreshCompletion(){
  const me=state.me;
  if(!me)return;
  const checks={'имя':$('#p_name').value.trim(),'описание':$('#p_about').value.trim(),
    'опыт':$('#p_exp').value.trim(),'направления':state.cats.size,'фото профиля':me.photo_url,'фото работ':me.portfolio?.length};
  const missing=Object.keys(checks).filter(k=>!checks[k]);
  const count=Object.keys(checks).length;
  $('#profileProgress').value=count-missing.length;
  $('#profilePercent').textContent='Анкета заполнена на '+Math.round(100*(count-missing.length)/count)+'%';
  $('#profileMissing').textContent=missing.length?'Добавьте '+missing.join(', '):'Все разделы заполнены';
}
$('[data-mv="profile"]').addEventListener('input',refreshCompletion);
$('#previewProfile').onclick=()=>{
  const profile={...state.me,...state.flags,name:$('#p_name').value.trim(),about:$('#p_about').value.trim(),
    experience_years:$('#p_exp').value,categories:CATS.filter(c=>state.cats.has(c.code)).map(c=>c.title)};
  $('#profileContent').innerHTML=window.dmProfile.profileHtml(profile);
  $('#previewDialog').showModal();
};
function onMe(me){
  state.me=me;
  $('#p_name').value=me.name||'';
  $('#p_about').value=me.about||'';
  $('#p_exp').value=me.experience_years??'';
  state.cats=new Set(me.categories||[]);
  state.flags.has_tools=!!me.has_tools;state.flags.has_car=!!me.has_car;
  state.self=me.self_employed||'none';
  if(me.photo_url){
    const av=$('#p_avatarText');
    av.textContent='';
    const img=new Image();img.src=me.photo_url;img.alt='';
    av.append(img);
  }
  refreshCompletion();
  $('#p_nameHead').textContent=me.name||'Ваша анкета';
  $('#p_statusLine').textContent=me.status==='active'?(me.verified?'Проверенный мастер · в ленте заявок':'Активен · в ленте заявок'):'На модерации';
  renderChips();renderPortfolio(me.portfolio||[]);
  $('#docsNote').textContent=(me.documents_count?('Загружено документов: '+me.documents_count+' · на проверке'):'');
  if(me.qr_url)$('#p_qr').src=me.qr_url;
  $('#p_refCount').textContent='Переходов по ссылке: '+(me.ref_clicks||0);
  // Если браузер уже когда-то дал разрешение на уведомления (Notification.permission==='granted'),
  // но подписка на сервере не сохранилась — например мастер нажал «Включить уведомления» ДО входа
  // в кабинет, запрос улетел без сессии (401) и тихо потерялся (баг, 2026-09-22) — тут молча
  // пробуем подписаться повторно теперь, когда сессия точно есть. Если permission ещё 'default',
  // ничего не делаем: запрос разрешения должен идти по клику на баннер pwa.js, а не сам по себе.
  try{
    if('Notification' in window && Notification.permission==='granted' && typeof window.enablePush==='function'){
      window.enablePush().catch(()=>{});
    }
  }catch(e){}
}

async function loadCats(){
  try{const r=await fetch('/api/categories');const d=await r.json();if(d&&d.categories&&d.categories.length)CATS=d.categories;}catch(e){}
  buildChips();
}
// Чипы направлений — в анкете и на экране регистрации/активации (общий state.cats)
function buildChips(){
  const html=CATS.map(c=>`<span class="chip" data-cat="${esc(c.code)}" tabindex="0" role="button">${esc(c.title)}</span>`).join('');
  document.querySelectorAll('.catchips').forEach(el=>{el.innerHTML=html;});
  renderChips();
}
function renderChips(){
  refreshCompletion();
  document.querySelectorAll('[data-cat]').forEach(c=>c.classList.toggle('on',state.cats.has(c.dataset.cat)));
  document.querySelectorAll('[data-flag]').forEach(c=>c.classList.toggle('on',state.flags[c.dataset.flag]));
  document.querySelectorAll('[data-self]').forEach(c=>c.classList.toggle('on',c.dataset.self===state.self));
}
document.addEventListener('click',e=>{
  const c=e.target.closest('[data-cat]');if(c){state.cats.has(c.dataset.cat)?state.cats.delete(c.dataset.cat):state.cats.add(c.dataset.cat);renderChips();}
  const f=e.target.closest('[data-flag]');if(f){state.flags[f.dataset.flag]=!state.flags[f.dataset.flag];renderChips();}
  const s=e.target.closest('[data-self]');if(s){state.self=s.dataset.self;renderChips();}
});

// ---- Ссылка для клиентов (QR в анкете) ----
$('#refCopyBtn').onclick=async()=>{
  if(!state.me||!state.me.ref_link)return;
  const btn=$('#refCopyBtn'),old=btn.textContent;
  try{await navigator.clipboard.writeText(state.me.ref_link);btn.textContent='Скопировано';}
  catch(e){btn.textContent='Не скопировалось — введите вручную';}
  setTimeout(()=>{btn.textContent=old;},1800);
};
if(navigator.share){
  $('#refShareBtn').hidden=false;
  $('#refShareBtn').onclick=async()=>{
    if(!state.me||!state.me.ref_link)return;
    try{await navigator.share({title:'Дом Мастеров',text:'Сборка мебели, установка дверей и сантехника в Якутске:',url:state.me.ref_link});}
    catch(x){}
  };
}

$('#profSave').onclick=async()=>{
  err('profErr','');
  if(!state.cats.size)return err('profErr',NEED_CAT);
  try{
    await jput('/master/profile',{
      name:$('#p_name').value.trim(),about:$('#p_about').value.trim(),
      experience_years:$('#p_exp').value.trim(),
      categories:[...state.cats],
      has_tools:state.flags.has_tools,has_car:state.flags.has_car,self_employed:state.self
    });
    const me=await api('/master/me');onMe(me);
    err('profErr','');$('#profSave').textContent='Сохранено ✓';
    setTimeout(()=>$('#profSave').textContent='Сохранить анкету',1500);
  }catch(e){err('profErr',e.message);}
};

$('#p_photo').onchange=e=>uploadFile('/master/photo','photo',e.target.files[0],()=>api('/master/me').then(onMe));
$('#p_portUpload').onchange=e=>uploadMany('/master/portfolio','photos',e.target.files,()=>api('/master/me').then(onMe));
$('#p_docs').onchange=e=>uploadMany('/master/documents','docs',e.target.files,()=>api('/master/me').then(m=>{onMe(m);$('#docsNote').textContent='Документы отправлены на проверку';}));

async function uploadFile(path,field,file,done){if(!file)return;const fd=new FormData();fd.append(field,file);await api(path,{method:'POST',body:fd});done&&done();}
async function uploadMany(path,field,files,done){if(!files.length)return;const fd=new FormData();[...files].forEach(f=>fd.append(field,f));await api(path,{method:'POST',body:fd});done&&done();}

function renderPortfolio(items){
  const el=$('#p_portfolio');
  if(!items.length){el.innerHTML='<div class="pf"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5L5 20"/></svg><span>нет фото</span></div>';return;}
  el.innerHTML=items.map(p=>`<div class="pf" style="background-image:url('${p.photo_url}');background-size:cover"></div>`).join('');
}

$('#logoutBtn').onclick=async()=>{try{await api('/master/logout',{method:'POST'});}catch(e){}location.href='/m';};

if(!(window.matchMedia('(display-mode: standalone)').matches||window.navigator.standalone)){$('#installBtn').hidden=false;}
$('#installBtn').onclick=()=>window.pwaInstallNow&&window.pwaInstallNow();

// ---- Лента заявок ----
async function loadFeed(){
  try{
    const {orders=[]}=await api('/master/feed');
    $('#feedStatus').hidden=true;   // связь есть — убрать прошлое сообщение об ошибке
    const sig=JSON.stringify(orders);if(sig===state.feedSig)return;state.feedSig=sig;   // не перерисовывать, если ничего не изменилось
    const list=$('#feedList');$('#feedEmpty').hidden=orders.length>0;
    list.innerHTML=orders.map(o=>orderCard(o)).join('');
    list.querySelectorAll('[data-offer]').forEach(b=>b.onclick=()=>openOffer(orders.find(x=>x.id==b.dataset.offer)));
    list.querySelectorAll('[data-ph]').forEach(el=>{el.onclick=()=>{const o=orders.find(x=>x.id==el.dataset.ph);if(o)openViewer(o.photos,0);};});
  }catch(e){if(e.message!=='auth')$('#feedStatus').textContent=e.message,$('#feedStatus').hidden=false;}
}
// Автообновление каждые 15 с: пока приложение открыто, на вкладке «Лента» подтягиваются новые заявки,
// на «Мои заказы» — выбор клиента и смена статусов. Руками обновлять не нужно. Также — сразу при
// возвращении в приложение и появлении связи.
function viewOn(v){var el=document.querySelector('[data-mv="'+v+'"]');return !!(el&&el.classList.contains('on'));}
function refreshNow(){
  if(viewOn('offer')&&state.offerOrder){
    const order=state.offerOrder;
    return api('/master/feed').then(({orders})=>{
      if(!viewOn('offer')||state.offerOrder!==order)return;
      const updated=orders.find(o=>o.id===order.id);
      if(!updated)return;
      if(JSON.stringify(order.other_offers)!==JSON.stringify(updated.other_offers)){
        order.other_offers=updated.other_offers;
        $('#otherOffers').innerHTML=alternatives(updated);
      }
    }).catch(()=>{});
  }
  if(viewOn('feed'))return loadFeed();
  if(viewOn('deals'))return loadDeals();
}
function autoRefresh(){
  if(document.visibilityState!=='visible'||!state.me)return;
  refreshNow();
}
setInterval(autoRefresh,15000);
document.addEventListener('visibilitychange',autoRefresh);
window.addEventListener('online',autoRefresh);
// «Потяните вниз, чтобы обновить» — в установленном приложении нет обновления страницы браузера (ptr.js)
if(window.pullToRefresh)pullToRefresh({isActive:function(){return !!state.me&&(viewOn('feed')||viewOn('deals'));},onRefresh:async function(){await refreshNow();}});
function compose(o){
  const items=(o.items||[]).map(i=>i.nm+' ×'+(i.qty||1)+(i.unit?' '+i.unit:'')).join(', ');
  return esc(`№${o.id} · ${items||'Заказ'}`);
}
const mark=path=>`<svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
const pin=mark('M12 22S4 14 4 9a8 8 0 1 1 16 0c0 5-8 13-8 13ZM15 9a3 3 0 1 1-6 0 3 3 0 0 1 6 0');
const clock=mark('M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2');
function alternatives(o){
  if(!o.other_offers?.length)return '<div class="dm-sub">Других откликов пока нет</div>';
  return `<div class="dm-alternatives"><b>Другие отклики · ${o.other_offers.length}</b>${o.other_offers.map(f=>
    `<div><b>${fmt(f.price_rub)}</b><span>${f.can_start_at?visitFormat.format(new Date(f.can_start_at)):'Время не указано'}</span></div>`
  ).join('')}</div>`;
}
const budget=o=>o.budget_rub>0?'Бюджет '+fmt(o.budget_rub):'Бюджет не указан';
function orderCard(o){
  const mine=o.my_offer?`<span class="badge b-prog">Ваш отклик ${fmt(o.my_offer.price_rub)}</span>`:'';
  const when=[dateRu(o.preferred_date),o.preferred_time].filter(Boolean).map(esc).join(' · ');
  return `<div class="card ordcard">
    <div class="ordtop"><h3>${compose(o)}</h3>${mine||'<span class="badge b-new">Новый</span>'}</div>
    <div class="dm-sub">${esc(o.category_label)} · ${budget(o)}</div>
    <div class="dm-info">${clock} ${when||'По договорённости'}</div>
    <div class="dm-info">${pin} ${esc(o.address||o.district||'Адрес уточняется')}</div>
    ${o.photos_count?`<button class="dm-link" data-ph="${o.id}">Фото клиента · ${o.photos_count}</button>`:'<p class="dm-sub">Без фото</p>'}
    ${alternatives(o)}
    <button class="btn navy" data-offer="${o.id}">${o.my_offer?'Изменить отклик':'Подробнее и откликнуться'}</button>
  </div>`;
}
function dateRu(d){const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(d||'');return m?m[3]+'.'+m[2]+'.'+m[1]:(d||'');}
function openOffer(o){
  state.offerOrder=o;
  const ph=o.photos||[];
  // Все поля, которые заполнил клиент (кроме имени и телефона — они открываются после выбора мастера)
  const row=(l,v)=>v?`<div class="drow"><span class="l">${l}</span><span class="v">${v}</span></div>`:'';
  const items=(o.items||[]).map(i=>esc(i.nm)+' × '+esc(i.qty)+(i.unit?' '+esc(i.unit):'')).join('<br>');
  const addons=(o.addons||[]).map(a=>esc(a.nm)).join('<br>');
  const when=[dateRu(o.preferred_date),o.preferred_time].filter(Boolean).map(esc).join(' ')||'по договорённости';
  $('#offerOrder').innerHTML=`<div class="ordtop"><h3>${compose(o)}</h3>${o.district?`<span class="badge b-new">${esc(o.district)}</span>`:''}</div>
    ${row('Категория',esc(o.category_label||''))}
    ${row('Адрес',esc(o.address||''))}
    ${row('Когда',when)}
    ${row('Что сделать',items)}
    ${row('Доп. работы',addons)}
    ${o.budget_rub>0?row('Бюджет клиента',fmt(o.budget_rub)):'<p class="dm-sub">Бюджет не указан</p>'}
    ${row('Комментарий',esc(o.comment||''))}
    <div id="otherOffers" aria-live="polite">${alternatives(o)}</div>
    ${ph.length?`<div class="eyebrow" style="margin-top:12px">Фото от клиента</div><div class="portfolio" id="offerPhotos"></div>`:''}`;
  if(ph.length)photoTiles($('#offerPhotos'),ph);
  const mine=o.my_offer;
  $('#o_price').value=o.previous_price_rub||mine?.price_rub||'';
  $('#o_price').readOnly=o.locked_price_rub!=null;
  $('#offerLimit').textContent=o.locked_price_rub!=null
    ? 'Цена зафиксирована. Можно менять время и комментарий.'
    : 'После первого отклика цену можно изменить один раз. Время указано по Якутску.';
  $('#offerSend').textContent=mine?'Сохранить отклик':'Отправить отклик';
  $('#o_note').value=mine?.note||'';
  const local=mine?.can_start_at?new Date(Date.parse(mine.can_start_at)+9*3600000).toISOString():'';
  $('#o_date').value=local.slice(0,10);
  $('#o_time').value=local.slice(11,16);
  err('offerErr','');showView('offer');
}
$('#offerBack').onclick=()=>{showView('feed');loadFeed();};
$('#offerSend').onclick=async()=>{
  err('offerErr','');
  const price=numOnly($('#o_price').value);
  if(price<300||price>9999999)return err('offerErr','Укажите цену от 300 до 9 999 999 ₽');
  const date=$('#o_date').value,time=$('#o_time').value;
  if(!!date!==!!time)return err('offerErr','Выберите и дату, и время выезда или оставьте оба поля пустыми');
  const previous=state.offerOrder.previous_price_rub;
  if(previous&&price!==previous&&!confirm('Изменить цену с '+fmt(previous)+' на '+fmt(price)+'? Повторно изменить её не получится.'))return;
  const can_start_at=date?date+'T'+time+':00+09:00':null;
  $('#offerSend').disabled=true;
  try{
    await jpost('/master/orders/'+state.offerOrder.id+'/offer',{price_rub:price,can_start_at,note:$('#o_note').value.trim()});
    showView('feed');loadFeed();
  }catch(e){err('offerErr',e.message);}finally{$('#offerSend').disabled=false;}
};

// ---- Мои сделки ----
const visitFormat=new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Yakutsk',day:'numeric',month:'long',hour:'2-digit',minute:'2-digit'});
let dealsRequest=0;
async function loadDeals(force=false){
  const list=$('#dealsList');
  if(!force&&list.querySelector('.agreement[open]'))return;
  try{
    const request=++dealsRequest;
    const {deals=[]}=await api('/master/deals');
    if(request!==dealsRequest||(!force&&list.querySelector('.agreement[open]')))return;
    const sig=JSON.stringify(deals)+deals.map(soon).join();if(sig===state.dealsSig)return;state.dealsSig=sig;
    $('#dealsEmpty').hidden=deals.length>0;
    list.innerHTML=deals.map(dealCard).join('');
    list.querySelectorAll('[data-done]').forEach(b=>b.onclick=()=>completeDeal(b));
    list.querySelectorAll('[data-agreement]').forEach(form=>form.onsubmit=e=>submitAgreement(e,form));
    deals.forEach(d=>{const box=list.querySelector('[data-dph="'+d.id+'"]');if(box)photoTiles(box,d.photos);});
  }catch(e){}
}
function agreementForm(d,alreadyDone=false){
  const fieldId=d.id+(alreadyDone?'done':'');
  return `<details class="agreement">
    <summary class="btn ${alreadyDone?'outline':'primary'}">${alreadyDone?'Работа уже выполнена':'Договорились'}</summary>
    <form data-agreement="${d.id}" data-mode="${alreadyDone?'done':'agreed'}">
      <div class="date-time-fields"><div class="field">
        <label for="visit-date-${fieldId}">${alreadyDone?'Дата работы':'Дата выезда'}</label>
        <div class="inp date-time-input"><input id="visit-date-${fieldId}" name="visit_date" type="date" required></div>
      </div>
      <div class="field">
        <label for="visit-time-${fieldId}">Время по Якутску</label>
        <div class="inp date-time-input"><input id="visit-time-${fieldId}" name="visit_time" type="time" required></div>
      </div>
      </div><div class="field"><label for="visit-price-${fieldId}">Итоговая сумма, ₽</label><input id="visit-price-${fieldId}" class="inp" name="price_rub" type="number" inputmode="numeric" min="300" max="9999999" step="1" required></div>
      <div class="formerr" role="alert" hidden></div>
      <button class="btn primary" type="submit">${alreadyDone?'Отметить выполненным':'Подтвердить договорённость'}</button>
    </form>
  </details>`;
}
async function submitAgreement(e,form){
  e.preventDefault();
  if(!form.reportValidity())return;
  const fields=new FormData(form), button=form.querySelector('button'), error=form.querySelector('.formerr');
  button.disabled=true;error.hidden=true;
  try{
    await jpost('/master/deals/'+form.dataset.agreement+'/status',{
      status:form.dataset.mode,
      already_done:form.dataset.mode==='done',
      visit_date:fields.get('visit_date'),
      visit_time:fields.get('visit_time'),
      price_rub:Number(fields.get('price_rub')),
    });
    await loadDeals(true);
  }catch(e){error.textContent=e.message;error.hidden=false;}
  finally{button.disabled=false;}
}
// Новый заказ (клиент выбрал мастера): надо позвонить клиенту и обсудить детали. Кнопка звонка — пока заказ не завершён.
function callBlock(d){
  if(d.status==='done'||!d.client_phone)return '';
  const btn=`<a class="btn outline" href="${telHref(d.client_phone)}" style="display:block;text-align:center;text-decoration:none;margin-top:10px">Позвонить клиенту</a>`;
  if(d.status!=='assigned')return btn;
  return `<div class="callout" style="margin-top:12px"><svg viewBox="0 0 24 24"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/></svg><div>Позвоните клиенту${d.client_name?' ('+esc(d.client_name)+')':''} и обсудите детали. Если не договоритесь — клиент вернёт заявку в поиск.</div></div>`+btn;
}
function soon(d){
  const left=Date.parse(d.scheduled_at)-Date.now();
  return left>=0&&left<=2*3600000;
}
function dealCard(d){
  const assigned=d.status==='assigned',done=d.status==='done';
  const status=done?'Выполнено':assigned?'Мастер назначен':'Договорились';
  return `<div class="card ordcard"><div class="ordtop"><h3>${compose(d)}</h3><span class="badge ${done?'b-done':'b-prog'}">${status}</span></div>
    <div class="metaline"><span>${pin} <b>${esc(d.address||d.district||'')}</b></span><span>${esc(d.client_name||'')} · ${esc(d.client_phone?phoneFmt(d.client_phone):'телефон откроется')}</span></div>
    <div class="dm-pair">
      <div><small>${assigned?'Цена отклика':'Сумма'}</small><strong>${fmt(d.agreed_price_rub)}</strong></div>
      <div><small>После комиссии</small><strong>${d.commission_rub==null?'—':fmt(d.agreed_price_rub-d.commission_rub)}</strong></div>
    </div>
    <div class="dm-sub">Комиссия сервиса · ${d.commission_rub==null?'уточняется':fmt(d.commission_rub)}</div>
    ${d.scheduled_at?`<div class="dm-info dm-visit ${!done&&soon(d)?'dm-soon':''}">${clock} ${!done&&soon(d)?'Скоро выезд':'Выезд'} · ${visitFormat.format(new Date(d.scheduled_at))}</div>`:''}
    ${callBlock(d)}
    ${(d.photos&&d.photos.length)?`<div class="eyebrow" style="margin-top:12px">Фото от клиента</div><div class="portfolio" data-dph="${d.id}"></div>`:''}
    ${assigned?agreementForm(d)+agreementForm(d,true):done?'':`<button class="btn primary" data-done="${d.id}">Выполнено</button>`}</div>`;
}
async function completeDeal(button){
  button.disabled=true;
  try{await jpost('/master/deals/'+button.dataset.done+'/status',{status:'done'});await loadDeals(true);}
  catch(e){alert(e.message);}
  finally{button.disabled=false;}
}
