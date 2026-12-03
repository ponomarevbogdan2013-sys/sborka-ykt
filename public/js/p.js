// ===== Кабинет партнёра — клиент (/api/partner/*) =====
const $=s=>document.querySelector(s);
const fmt=n=>Number(n||0).toLocaleString('ru-RU')+' ₽';
const numOnly=s=>parseInt(String(s).replace(/\D/g,''),10)||0;
let me=null;
// Ссылка для показа людям: «xn--14-…xn--p1ai» → «мастера14.рф», без https://. QR при этом не меняется.
function punyDecode(l){const b=36,o=[];let n=128,i=0,bias=72,d=l.lastIndexOf('-');
  for(let j=0;j<Math.max(d,0);j++)o.push(l.charCodeAt(j));
  for(let k=d>0?d+1:0;k<l.length;){const oi=i;let w=1;
    for(let t=b;;t+=b){const c=l.charCodeAt(k++);const dg=c-48<10?c-22:c-65<26?c-65:c-97<26?c-97:b;
      i+=dg*w;const tt=t<=bias?1:t>=bias+26?26:t-bias;if(dg<tt)break;w*=b-tt;}
    let dl=i-oi,h=o.length+1;dl=oi===0?Math.floor(dl/700):dl>>1;dl+=Math.floor(dl/h);let kk=0;
    while(dl>455){dl=Math.floor(dl/35);kk+=b;}bias=kk+Math.floor(36*dl/(dl+38));
    n+=Math.floor(i/h);i%=h;o.splice(i++,0,n);}
  return String.fromCodePoint(...o);}
function prettyLink(u){try{const x=new URL(u);
  const host=x.hostname.split('.').map(l=>l.startsWith('xn--')?punyDecode(l.slice(4)):l).join('.');
  return host+(x.port?':'+x.port:'')+(x.pathname==='/'?'/':x.pathname)+x.search;}catch(e){return u||'';}}

async function api(path,opts={}){
  const r=await fetch('/api'+path,{credentials:'include',...opts});
  if(r.status===401){showView('auth');pTabs.hidden=true;throw new Error('auth');}
  const ct=r.headers.get('content-type')||'';const d=ct.includes('json')?await r.json():await r.text();
  if(!r.ok)throw new Error((d&&d.error)||'Ошибка');return d;
}
const jpost=(p,b)=>api(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
function err(id,msg){const e=$('#'+id);if(!msg){e.hidden=true;return;}e.textContent=msg;e.hidden=false;}

const pTabs=$('#pTabs');
function showView(v){
  document.querySelectorAll('[data-pv]').forEach(x=>x.classList.toggle('on',x.dataset.pv===v));
  $('.screen').scrollTop=0;
  const inCab=['dash','orders','payout'].includes(v);
  pTabs.hidden=!inCab;
  if(inCab)document.querySelectorAll('#pTabs button').forEach(b=>b.classList.toggle('on',b.dataset.tab===v));
}
document.querySelectorAll('#pTabs button').forEach(b=>b.onclick=()=>{
  const t=b.dataset.tab;showView(t);
  if(t==='orders')loadOrders();if(t==='payout')loadPayouts();
});

(async function init(){
  try{const d=await api('/partner/me');onMe(d);showView('dash');}
  catch(e){showView('auth');}
})();

$('#pLoginBtn').onclick=async()=>{
  err('pAuthErr','');
  try{await jpost('/partner/login',{phone:$('#pa_phone').value.trim(),password:$('#pa_pass').value});
    onMe(await api('/partner/me'));showView('dash');}
  catch(e){err('pAuthErr',e.message==='auth'?'Неверный телефон или пароль':e.message);}
};

function onMe(d){
  me=d;
  $('#pTitle').textContent=d.title||'Партнёр';
  $('#pSub').textContent='Кабинет магазина';
  $('#tierText').textContent='Комиссия '+(d.commission_pct||5)+'%';
  $('#stClicks').textContent=d.scans||0;
  $('#stOrders').textContent=d.orders_count||0;
  $('#stDone').textContent=d.done_count||0;
  $('#stInWorkCount').textContent=Number(d.in_work_count||0).toLocaleString('ru-RU');
  $('#stInWorkCommission').textContent=fmt(d.in_work_commission_rub);
  $('#stEarned').textContent=fmt(d.total_earned_rub);
  $('#stBalance').textContent=fmt(d.balance_rub);
  $('#poBalance').textContent=fmt(d.balance_rub);
  if(d.qr_url)$('#pQr').src=d.qr_url;
  $('#pRef').textContent=prettyLink(d.ref_link);
  const locs=(d.locations||[]).filter(l=>l.ref_link!==d.ref_link);
  const hasLoc=locs.length>0;
  $('#locEyebrow').hidden=!hasLoc;
  $('#locList').hidden=!hasLoc;
  // С точками продаж общая ссылка главного кода не нужна — у каждой точки свой QR и свои цифры.
  $('#mainQr').hidden=hasLoc;
  if(hasLoc)$('#locList').innerHTML=locs.map((l,i)=>`
    <div class="card" style="padding:14px;margin:8px 0">
      <div style="font-weight:800;font-size:16px;margin-bottom:8px">${l.title}</div>
      <div class="statgrid" style="grid-template-columns:1fr 1fr 1fr">
        <div class="stat"><div class="n">${l.scans||0}</div><div class="l">сканирований QR</div></div>
        <div class="stat"><div class="n">${l.orders_count||0}</div><div class="l">заказов</div></div>
        <div class="stat"><div class="n">${l.done_count||0}</div><div class="l">выполнено</div></div>
      </div>
      <div class="reflink" style="margin:10px 0 0">${prettyLink(l.ref_link)}</div>
      <div style="display:flex;gap:8px;margin-top:10px">
        <button class="btn ghost" data-copy="${i}" style="margin:0">Скопировать</button>
        <a class="btn ghost" href="${l.qr_url}" target="_blank" rel="noopener" style="margin:0;text-decoration:none;display:inline-flex;align-items:center;justify-content:center">QR-код</a>
      </div>
    </div>`).join('');
  document.querySelectorAll('#locList [data-copy]').forEach(b=>b.onclick=async()=>{
    const l=locs[+b.dataset.copy];
    try{await navigator.clipboard.writeText('https://'+prettyLink(l.ref_link));b.textContent='Скопировано ✓';setTimeout(()=>b.textContent='Скопировать',1500);}catch(e){}
  });
}

$('#copyRef').onclick=async()=>{
  try{await navigator.clipboard.writeText(me.ref_link?'https://'+prettyLink(me.ref_link):'');$('#copyRef').textContent='Скопировано ✓';setTimeout(()=>$('#copyRef').textContent='Скопировать ссылку',1500);}catch(e){}
};
$('#toPayout').onclick=()=>{showView('payout');loadPayouts();};

const partnerOrderStatuses={
  open:['b-new','Поиск мастера'],assigned:['b-prog','Мастер назначен'],agreed:['b-prog','Договорились'],
  en_route:['b-prog','Мастер выехал'],working:['b-prog','В работе'],done:['b-done','Выполнено'],
  expired:['b-closed','Срок заявки истёк'],cancelled:['b-closed','Отменён'],
};
const emptyPartnerOrders={
  active:'Действующих заказов пока нет',
  done:'Выполненных заказов пока нет',
  expired:'Истёкших заявок пока нет',
  cancelled:'Отменённых заказов пока нет',
};
const orderDate=new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Yakutsk',dateStyle:'medium',timeStyle:'short'});
const htmlText=value=>String(value??'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const orderList=$('#pOrdersList'), orderMessage=$('#pOrdersEmpty'), orderMore=$('#pOrdersMore');
let orderFilter='active', orderAfter=null, orderRequest=0, ordersBusy=false, extraOrders=false;

function partnerOrderCard(o){
  const [badge,label]=partnerOrderStatuses[o.status]||['b-new','Заказ'];
  const commission=o.partner_commission_rub==null?null:fmt(o.partner_commission_rub);
  const price=o.agreed_price_rub==null?null:fmt(o.agreed_price_rub);
  const items=(o.items||[]).map(i=>[i.nm,i.qty>0?'× '+i.qty:null,i.unit].filter(Boolean).join(' ')).join(', ');
  const addons=(o.addons||[]).join(', ');
  const date=value=>value?orderDate.format(new Date(value)):null;
  const info=(name,value)=>value?`<dt>${name}</dt><dd>${htmlText(value)}</dd>`:'';
  return `<details class="card ordcard partner-order">
    <summary>
      <span class="ordtop"><b>№ ${htmlText(o.id)} · ${htmlText(o.title||'Заказ')}</b><span class="badge ${badge}">${label}</span></span>
      <span class="metaline">${[o.category_label,price].filter(Boolean).map(value=>`<span>${htmlText(value)}</span>`).join('')}</span>
      ${o.status==='done'&&commission?`<span class="budget partner-order-commission">${o.partner_commission_rub>0?'+':''}${commission} <small>вам</small></span>`:''}
      <span class="detail-toggle">Детали заказа</span>
    </summary>
    <dl>
      ${info('Работы',items)}
      ${info('Дополнительные работы',addons)}
      ${info('Точка продаж',o.location_title)}
      ${info('Оформлен',date(o.created_at))}
      ${info('Выезд мастера',date(o.scheduled_at))}
      ${info('Выполнен',date(o.completed_at))}
      ${info('Стоимость заказа',price)}
      ${o.status==='cancelled'?'':info(o.status==='done'?'Комиссия партнёра':'Ожидаемая комиссия',commission)}
    </dl>
  </details>`;
}

document.querySelectorAll('#pOrderFilters button').forEach(button=>button.onclick=()=>{
  orderFilter=button.dataset.status;
  document.querySelectorAll('#pOrderFilters button').forEach(b=>{
    const selected=b===button;
    b.classList.toggle('on',selected);
    b.setAttribute('aria-pressed',String(selected));
  });
  loadOrders();
});
orderMore.onclick=()=>loadOrders({append:orderAfter!==null});

async function loadOrders({append=false,background=false}={}){
  if(background&&(ordersBusy||extraOrders||orderList.querySelector('details[open]')))return;
  const request=++orderRequest;
  ordersBusy=true;
  orderMore.disabled=true;
  if(!append&&!background){
    orderAfter=null;
    extraOrders=false;
    orderList.replaceChildren();
    orderMore.hidden=true;
    orderMessage.textContent='Загружаем заказы…';
    orderMessage.hidden=false;
  }
  err('pOrdersError','');
  try{
    const params=new URLSearchParams({status:orderFilter});
    if(append)params.set('after',orderAfter);
    const {orders=[],next_after=null}=await api('/partner/orders?'+params);
    if(request!==orderRequest||(background&&orderList.querySelector('details[open]')))return;
    const cards=orders.map(partnerOrderCard).join('');
    if(append)orderList.insertAdjacentHTML('beforeend',cards);
    else orderList.innerHTML=cards;
    extraOrders=append;
    orderAfter=next_after;
    orderMore.textContent='Показать ещё';
    orderMore.hidden=orderAfter===null;
    orderMessage.textContent=emptyPartnerOrders[orderFilter];
    orderMessage.hidden=orderList.childElementCount>0;
  }catch(e){
    if(request!==orderRequest||e.message==='auth'||background)return;
    orderMessage.hidden=true;
    err('pOrdersError','Не удалось загрузить заказы');
    orderMore.textContent='Повторить';
    orderMore.hidden=false;
  }finally{
    if(request===orderRequest){
      ordersBusy=false;
      orderMore.disabled=false;
    }
  }
}

async function loadPayouts(){
  $('#poBalance').textContent=fmt(me&&me.balance_rub);
  try{
    const {payouts=[]}=await api('/partner/payouts');
    const st={requested:['b-new','на рассмотрении'],paid:['b-done','выплачено'],rejected:['b-done','отклонено']};
    $('#poHistory').innerHTML=payouts.length?payouts.map(p=>{
      const s=st[p.status]||['b-new',p.status];
      return `<div class="pstat"><span class="l">${(p.requested_at||'').slice(0,10)} · ${fmt(p.amount_rub)}</span><span class="badge ${s[0]}">${s[1]}</span></div>`;
    }).join(''):'<div class="pstat"><span class="l">Выводов пока нет</span></div>';
  }catch(e){}
}

$('#poSend').onclick=async()=>{
  err('poErr','');
  const amount=numOnly($('#po_amount').value);
  const details=$('#po_details').value.trim();
  if(amount<1)return err('poErr','Укажите сумму');
  if(amount>(me&&me.balance_rub||0))return err('poErr','Больше доступного баланса');
  if(!details)return err('poErr','Укажите куда перевести');
  try{
    await jpost('/partner/payout',{amount_rub:amount,details});
    $('#po_amount').value='';$('#po_details').value='';
    onMe(await api('/partner/me'));loadPayouts();
    $('#poSend').textContent='Заявка отправлена ✓';setTimeout(()=>$('#poSend').textContent='Запросить вывод',1800);
  }catch(e){err('poErr',e.message);}
};

// Автообновление каждые 15 с: цифры, заказы и выплаты подтягиваются сами, пока приложение открыто.
// Поля ввода (сумма и реквизиты вывода) не трогаем — обновляются только подписи и списки.
function refreshNow(){
  const cur=document.querySelector('[data-pv].on');
  const v=cur&&cur.dataset.pv;
  const jobs=[api('/partner/me').then(onMe)];
  if(v==='orders')jobs.push(loadOrders({background:true}));
  if(v==='payout')jobs.push(loadPayouts());
  return Promise.all(jobs).then(()=>true).catch(()=>false);   // false — нет связи
}
function autoRefresh(){
  if(document.visibilityState!=='visible'||pTabs.hidden)return;
  refreshNow();
}
setInterval(autoRefresh,15000);
document.addEventListener('visibilitychange',autoRefresh);
window.addEventListener('online',autoRefresh);
// «Потяните вниз, чтобы обновить» — в установленном приложении нет обновления страницы браузера (ptr.js)
if(window.pullToRefresh)pullToRefresh({isActive:()=>!pTabs.hidden,onRefresh:refreshNow});
