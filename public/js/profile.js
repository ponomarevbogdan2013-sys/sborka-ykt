// Общая анкета и предпросмотр мастера.
(function(){
  const OK='<svg viewBox="0 0 24 24"><path d="M4 12l5 5L20 6"/></svg>';
  const VERIF='<span class="verif">'+OK+'</span>';
  const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  const yearsWord=n=>{const t=n%100,u=n%10;return n+' '+((t>10&&t<15)?'лет':u===1?'год':(u>1&&u<5)?'года':'лет');};
  function profileHtml(m,offerId){
    const experience=Number(m.experience_years);
    const ini=String(m.name||'М').trim().split(/\s+/).slice(0,2).map(w=>w[0]||'').join('').toUpperCase()||'М';
    const av=m.photo_url
      ?`<div class="pav" style="background-image:url('${esc(m.photo_url)}');background-size:cover;background-position:center"></div>`
      :`<div class="pav">${esc(ini)}</div>`;
    const skills=(m.categories||[]).concat(m.has_tools?['Свой инструмент']:[],m.has_car?['Есть автомобиль']:[]);
    const pf=(m.portfolio||[]).map(p=>`<div class="pf" style="background-image:url('${esc(p.photo_url)}');background-size:cover;background-position:center"></div>`).join('');
    const rv=(m.reviews||[]).map(r=>`<div class="review"><div class="rvtop"><span class="who">${esc(r.who)}</span><span class="stars">${'★'.repeat(r.rating||0)}${'☆'.repeat(5-(r.rating||0))}</span></div>${r.text?`<p>${esc(r.text)}</p>`:''}</div>`).join('');
    return `<div class="profhead">${av}<div>
        <h3>${esc(m.name||'Мастер')} ${m.verified?VERIF:''}</h3>
        ${m.about?`<div class="pm">${esc(m.about)}</div>`:''}
      </div></div>
      <div class="pad">
        <div class="statgrid">
          <div class="stat"><div class="n">${Number(m.rating_avg||5).toFixed(1).replace('.',',')}</div><div class="l">рейтинг</div></div>
          <div class="stat"><div class="n">${experience>0?yearsWord(experience):'—'}</div><div class="l">опыт</div></div>
        </div>
        ${skills.length?`<div class="eyebrow" style="margin-top:6px">Что умеет</div><div class="skills">${skills.map(s=>`<span class="skill">${esc(s)}</span>`).join('')}</div>`:''}
        <div class="eyebrow">Портфолио</div>
        ${pf?`<div class="portfolio">${pf}</div>`:'<p class="note">Мастер пока не добавил фото работ.</p>'}
        <div class="eyebrow">Отзывы</div>
        ${rv?`<div class="card" style="padding:2px 14px">${rv}</div>`:'<p class="note">Отзывов пока нет.</p>'}
        ${offerId?`<button class="btn primary" style="margin-top:16px" data-choose-prof="${esc(offerId)}">Выбрать этого мастера</button>`:''}
      </div>`;
  }
  document.querySelectorAll('.back,.zref,span.chip').forEach(el=>{
    el.setAttribute('role','button');el.tabIndex=0;
  });
  document.addEventListener('keydown',e=>{
    if((e.key==='Enter'||e.key===' ')&&e.target.matches('[role=button],[role=checkbox]')){
      e.preventDefault();e.target.click();
    }
  });
  window.dmProfile={profileHtml,yearsWord};
})();
