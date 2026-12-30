const $=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)]
const mix=(a,b,t)=>a+(b-a)*t,cl=x=>Math.max(0,Math.min(1,x)),S=(a,b,x)=>{let t=cl((x-a)/(b-a));return t*t*(3-2*t)}
let p=0,clock=0,paused=matchMedia('(prefers-reduced-motion: reduce)').matches,mx=0,my=0,px=0,py=0,last=0,dirty=true,raf,video,render,dispose
// Keep native input interruptible. Button travel and wheel smoothing never stack.
let journey=null,velocity=0,range=1
function measure(){
 range=Math.max(1,document.documentElement.scrollHeight-innerHeight)
 dirty=true
}
function go(i){
 const length=Math.abs(i-p)
 if(paused||length<.003){
  journey=null;velocity=0;scrollTo(0,i*range/3);dirty=true
 }else journey={from:p,to:i,time:0,duration:480+460*length}
}
function interrupt(){journey=null}
for(const type of ['wheel','touchstart','pointerdown','keydown'])
 addEventListener(type,interrupt,{passive:true})
measure()
function advance(dt){
 if(journey){
  const j=journey
  j.time+=dt
  const u=paused?1:cl(j.time/j.duration)
  p=mix(j.from,j.to,u*u*u*(10+u*(-15+6*u)))
  velocity=0
  scrollTo(0,p*range/3)
  if(u===1)journey=null
  return
 }
 const target=3*cl(scrollY/range)
 const delta=p-target
 if(paused||Math.abs(delta)<.00012&&Math.abs(velocity)<.001){
  p=target;velocity=0;return
 }
 // Critically damped response, bounded speed for large trackpad jumps.
 const seconds=dt/1000,omega=17,decay=Math.exp(-omega*seconds)
 const c=velocity+omega*delta
 const next=target+(delta+c*seconds)*decay
 const limit=2.15
 velocity=Math.min(limit,Math.max(-limit,(velocity-omega*c*seconds)*decay))
 p=Math.min(3,Math.max(0,p+Math.max(-limit*seconds,Math.min(limit*seconds,next-p))))
}
all('[data-to]').forEach(e=>e.onclick=()=>go(+e.dataset.to))
all('#rail button').forEach((e,i)=>e.onclick=()=>go(i))
$('#next').onclick=()=>go((Math.round(p)+1)%4)
const translations={
 '#download':'Скачать','#donate':'Поддержать',
 'h1':'Всё<br>синхронно<span>.</span>',
 'section:nth-of-type(1) p':'Синхронизируйте камеры и рекордеры по таймкоду и звуку.',
 'section button.blue':'Скачать бесплатно <b>↓</b>',
 'section:nth-of-type(2) h2':'Разные ракурсы.<br>Один момент<span>.</span>',
 'section:nth-of-type(2) p':'TimesynCam сравнивает звук с разных камер и выравнивает клипы на таймлайне.',
 'section:nth-of-type(3) h2':'Всё готово<br>к монтажу<span>.</span>',
 'section:nth-of-type(3) p':'Экспортируйте таймлайн в FCPXML для DaVinci Resolve или в XML для Premiere Pro.',
 '.steps':'Импорт <span>→</span> Синхронизация <span>→</span> Экспорт',
 '.end h2':'Меньше рутины.<br>Больше творчества<span>.</span>',
 '.version':'v0.5.7 · Все версии ↗'
}
const english=Object.fromEntries(Object.keys(translations).map(k=>[k,$(k).innerHTML]))
let ru=false
function language(lang){
 ru=lang==='ru'
 document.documentElement.lang=lang
 document.title=ru?'TimesynCam — Всё синхронно.':'TimesynCam — Everything in sync.'
 for(const [key,value] of Object.entries(ru?translations:english))$(key).innerHTML=value
 all('.languages button').forEach(b=>b.setAttribute('aria-pressed',String(b.lang===lang)))
 all('#rail button').forEach((b,i)=>b.ariaLabel=(ru?['Обзор','Синхронизация','Монтаж','Скачать']:['Overview','Sync','Workflow','Download'])[i])
 dirty=true
}
all('.languages button').forEach(b=>b.onclick=()=>{
 language(b.lang)
 try{localStorage.setItem('timesyncam.language',b.lang)}catch{}
})
let preferred
try{preferred=localStorage.getItem('timesyncam.language')}catch{}
language(preferred||(/^ru/i.test(navigator.language)?'ru':'en'))
function motion(){
 $('#pause').textContent=paused?'▶':'Ⅱ'

 if(video)paused?video.pause():video.play().catch(()=>{})
 dirty=true
}
$('#pause').onclick=()=>{paused=!paused;motion()}
onpointermove=e=>{if(e.pointerType==='touch')return;mx=e.clientX/innerWidth-.5;my=e.clientY/innerHeight-.5}
onresize=measure;onscroll=()=>dirty=true
let previousUI
const sections=all("section")
function layout(){
 const n=Math.round(p)
 sections.forEach((el,i)=>{
 const d=p-i,a=1-S(.29,.525,Math.abs(d))
 if(!a&&el.style.visibility==='hidden')return
 el.style.visibility=a?'visible':'hidden';el.style.opacity=a;el.style.transform='translateY('+(-50-d*22)+'%)'
 })
 const state=[n,ru,paused,p>=.98].join()
 if(state===previousUI)return
 previousUI=state
 $('#pause').ariaLabel=ru?(paused?'Включить анимацию':'Остановить анимацию'):(paused?'Play motion':'Pause motion')
 $('#next').ariaLabel=ru?(n===3?'Наверх':'Далее'):(n===3?'Back to top':'Next')
 all('#rail button').forEach((e,i)=>e.classList.toggle('on',i===n))
 $('output').textContent='0'+(n+1)+' / 04'
 $('small').textContent=ru?(n===3?'Наверх':'Листайте вниз'):(n===3?'Back to top':'Scroll to explore')
 $('i').textContent=n===3?'↑':'↓'
 $('#status').textContent=ru?(p>=.98?'●  Синхронизировано':'◌  Сопоставляем звук…'):(p>=.98?'●  Synchronized':'◌  Matching audio…')
 $('#status').style.color=p>=.98?'#3ccf7e':''
 $('#fallback').className=n===2?'ui':''
 $('#fallback').style.opacity=n===3?.09:1
}
function init(T){
 const canvas=$('canvas'),r=new T.WebGLRenderer({canvas,alpha:true,antialias:true}),scene=new T.Scene(),camera=new T.PerspectiveCamera(42,1,.05,60)
 const loader=new T.TextureLoader(),still=loader.load('surf.jpg',()=>dirty=true),ui=loader.load('main.png',()=>dirty=true)
 video=document.createElement('video');video.muted=video.loop=video.playsInline=true;video.src='surf.mp4'
 const movie=new T.VideoTexture(video)
 const box=new T.BoxGeometry(),plane=new T.PlaneGeometry()
 function mesh(geo,mat,parent=scene){let m=new T.Mesh(geo,mat);parent.add(m);return m}
 function panel(tex,parent){return mesh(plane,new T.MeshBasicMaterial({map:tex,transparent:true,depthWrite:false}),parent)}
 function draw(w,h,paint){let c=document.createElement('canvas');c.width=w;c.height=h;paint(c.getContext('2d'));return new T.CanvasTexture(c)}
 const key=new T.PointLight(0x398aff,3,18);scene.add(key,new T.AmbientLight(0x8799bc,.7))
 const plate=panel(ui),colors=['#469aff','#b17dff','#33d4bd']
 const frag=`
 varying vec2 v;uniform sampler2D film;uniform float row,band,sweep,lock,dock,t,blur,monitor,alpha;uniform vec3 tint;
 float hash(float n){return fract(sin(n*12.23)*4375.13);}
 void main(){
 float x=v.x,y=v.y;
 vec2 f=vec2(x*3.,(y-band)/(1.-band));
 f.y=.5+(f.y-.5)*(1.-.5*min(1.,(band-.218)/.28));if(monitor>.5)f=vec2(x+1.,y);
 vec2 uv=(vec2(f.x,2.-row+clamp(f.y,0.,1.)) + vec2((.5-fract(f.x))*.024,(.5-clamp(f.y,0.,1.))*.14))/3.;
 vec3 c=texture2D(film,uv).rgb;
 if(blur>.01){vec3 s=vec3(0.);for(int i=0;i<10;i++){float a=float(i)*2.4;s+=texture2D(film,uv+vec2(cos(a),sin(a))*blur*.013*sqrt(float(i))).rgb;}c=mix(c,s*.1,blur);}
 if(monitor>.5){gl_FragColor=vec4(c,alpha);return;}
 c*=smoothstep(0.,.009,min(fract(f.x),1.-fract(f.x)));
 float u=x*280.;
 float signal=.09+.44*pow(abs(sin(u*.060)*cos(u*.153)),2.)+.5*exp(-abs(u-140.)*.09)+.31*pow(abs(cos(u*.039)),8.);
 float noise=mix(hash(floor(u)),hash(floor(u)+1.),smoothstep(0.,1.,fract(u)));
 float h=signal*(.34+.84*noise+.04*sin(u+row));
 float aa=clamp(fwidth(y)/band*1.6,.04,.32);
 vec3 wave=tint*(.26+.1*y/band)+tint*1.14*smoothstep(-aa,aa,h-abs(2.*y/band-1.));
 c=mix(wave,c,smoothstep(band-fwidth(y),band+fwidth(y),y));
 c=mix(c,tint*(.63+.37*step(.38,y)),dock*.75);
 float edge=min(min(x,1.-x)*4.,min(y,1.-y));
 c+=tint*(.65*exp(-edge*80.)+.12*exp(-abs(x-.52-.38*sin(t*.4+row))*12.));
 c+=vec3(.37,.68,1.)*exp(-abs(x-sweep)*36.)+vec3(.35,1.,.72)*lock*.26;
 gl_FragColor=vec4(c,1.);
 }`
 function shader(i,monitor){
 const uniforms={}
 for(let [k,value] of Object.entries({alpha:1,row:i,film:still,tint:new T.Color(colors[i]),band:.2,sweep:-1,lock:0,dock:0,t:0,blur:0,monitor}))uniforms[k]={value}
 return new T.ShaderMaterial({uniforms,fragmentShader:frag,vertexShader:'varying vec2 v;void main(){v=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}'})
 }
 const tracks=colors.map((color,i)=>{
 let g=new T.Group();scene.add(g)
 let shell=mesh(box,new T.MeshStandardMaterial({color,roughness:.27,metalness:.57}),g)
 shell.scale.set(1.007,1.038,.052);shell.position.z=-.028
 let face=mesh(plane,shader(i,0),g),screen=mesh(plane,shader(i,1))
 screen.material.transparent=true;screen.material.depthWrite=false;screen.renderOrder=1
 let label=panel(draw(420,82,c=>{
 c.fillStyle='#0b1019d9';c.beginPath();c.roundRect(0,0,420,82,13);c.fill();c.fillStyle=color;c.fillRect(22,27,25,25);c.font='bold 39px monospace';c.fillStyle='white';c.fillText('CAM 0'+(i+1),69,54);c.fillStyle='#ccd2dc';c.font='31px monospace';c.fillText('4K',343,52)
 }),g);label.scale.set(.18,.15,1);label.position.set(-.395,.398,.008)
 return {g,face,screen,label}
 })
 const ruler=panel(draw(2400,150,c=>{
 c.fillStyle='#adbfdc';c.font='32px monospace'
 for(let i=0;i<120;i++){c.fillRect(i*20,136,2,i%10?-15:-42);if(!(i%20))c.fillText('00:00:0'+i/20+':00',i*20,67)}
 }))
 const line=panel(draw(128,1400,c=>{
 let grad=c.createLinearGradient(0,0,128,0);['#ff554400','#ff554433','#ff554400'].forEach((s,i)=>grad.addColorStop(i/2,s));c.fillStyle=grad;c.fillRect(0,40,128,1360);c.fillStyle='#ff594f';c.fillRect(62,34,4,1366);c.beginPath();c.moveTo(38,1);c.lineTo(90,1);c.lineTo(64,43);c.fill()
 }))
 line.renderOrder=5
 let geo=new T.BufferGeometry();geo.setAttribute('position',new T.Float32BufferAttribute(Array.from({length:2700},()=>Math.random()*22-11),3))
 let dust=new T.Points(geo,new T.PointsMaterial({color:0x83aaff,size:.014,transparent:true,opacity:.45}));scene.add(dust)
 let W,H,quality=Math.min(devicePixelRatio,1.6),slow=0
 render=(dt)=>{
 let w=innerWidth,h=innerHeight,m=w<=h
 if(dt>28&&!paused)slow++;else slow=Math.max(0,slow-1)
 if(slow>36&&quality>.85){quality=Math.max(.85,quality-.2);W=0;slow=0}
 if(w!==W||h!==H){W=w;H=h;const ratio=Math.min(devicePixelRatio,quality,Math.sqrt(3000000/w/h));r.setDrawingBufferSize(w,h,ratio);canvas.style.width=w+"px";canvas.style.height=h+"px";camera.aspect=w/h;camera.updateProjectionMatrix()}
 let a=S(0,.73,p),sync=S(.49,.985,p),d=S(1.04,1.98,p),e=S(2.03,3,p)
 const fly=Math.sin(a*Math.PI),release=S(.12,1,e)
 const parallax=(1-d)*.75
 let z=10-3*a+2*d+4*e
 camera.position.set(px*.42*parallax+fly*.29,py*.29*parallax+fly*.14,z);camera.lookAt(0,0,0)
 let unit=2*Math.tan(21*Math.PI/180),cx=m?.50:.716,cy=m?.674:.516
 function place(o,x,y,width,height,depth){
 let scale=(z-depth)*unit
 o.position.set((x-.5)*scale*w/h,(.5-y)*scale,depth)
 o.scale.set(width*scale*w/h,height*scale,1)
 }
 let wide=Math.min(m?Math.min(.94,.65*h/w):.49,h/w*.99),high=wide*w/h*472/760
 let size=Math.min(m?Math.min(.84,.425*h/w):.485,h/w*.82),th=size*w/h*.207
 let spacing=m?Math.min(.108,th*1.31):Math.min(.211,th*1.27)
 let centerY=cy-.13*e
 place(plate,cx,centerY,wide,high,-.15);plate.material.opacity=S(.12,.94,d)*(1-S(0,.42,e))
 key.position.set(2+px*3,2*Math.sin(clock*.6),3+fly)
 dust.rotation.y=clock*.005+p*.23
 tracks.forEach(({g,face,screen,label},i)=>{
 let j=i-1,depth=mix([-.85,1.05,.12][i]+fly*(i===1?1.1:0),0,a*.6+sync*.4)-S(.45,1,e)*(2+i)
 let x=cx+mix([.042,-.021,.023][i],[.045,-.042,.024][i],a)*(1-sync)*(m?.6:1)
 let y=cy+j*spacing*(1-.12*a)+.005*Math.sin(clock*.63+i*2)*(1-sync)
 let width=size*(1+fly*.075-.1*a),height=th*(1+.055*fly-.18*a)
 x=mix(x,cx+.046*wide,d);y=mix(y,centerY+high*(.202+i*.057),d)
 width=mix(width,wide*.69,d);height=mix(height,high*.047,d)
 place(g,mix(x,.5+j*.39,release),mix(y,.5+j*.34,release),mix(width,.75,release),mix(height,.16,release),depth)
 g.rotation.set((.095-j*.045)*(1-a),[.34,.32,.42][i]*(1-sync)+.07*fly,([.15,.115,.08][i]+.009*Math.sin(clock*.4+i))*(1-a)+.28*release)
 label.material.opacity=1-S(.1,.7,d)
 place(screen,cx+wide*(.114+j*.252),centerY-high*.284,wide*.239,high*.233,-.1)
 screen.visible=plate.material.opacity>0;screen.material.uniforms.alpha.value=plate.material.opacity
 let tex=video.readyState>=2?movie:still
 for(let mat of [face.material,screen.material])mat.uniforms.film.value=tex
 let u=face.material.uniforms
 u.t.value=clock;u.blur.value=e;u.band.value=.218+.28*a-.17*d;u.dock.value=d;u.sweep.value=mix(-.2,1.2,S(.26,.94,p));u.lock.value=Math.exp(-((p-.92)**2)/.00115)
 })
 place(ruler,cx,cy-spacing*1.65,size*1.02,size*w/h*.069,1+fly*.7)
 ruler.rotation.set(.1,.34,.158);ruler.material.opacity=.8*(1-a)*(m?.45:1)
 place(line,cx+.035*(1-sync),cy, .055*h/w,spacing*(3.48-.8*a),1.65+.55*fly)
 line.material.opacity=1-d
 canvas.style.opacity=1-.86*S(.04,.77,e)
 r.render(scene,camera)
 }
 dispose=()=>{scene.traverse(o=>{o.geometry?.dispose();o.material?.map?.dispose();o.material?.dispose()});[still,movie,ui].forEach(t=>t.dispose());r.dispose();video.pause()}
 $('#fallback').hidden=true
 canvas.onwebglcontextlost=()=>{$('#fallback').hidden=false;render=null}
}
try{init(THREE)}catch(err){console.warn(err)}
motion()
function frame(now){
 const dt=last?Math.min(40,now-last):16.67
 last=now
 const before=p
 advance(dt)
 const update=dirty||p!==before
 if(update)layout()
 if(!paused){
  clock+=dt*.001
  const follow=1-Math.exp(-dt/175)
  px=mix(px,mx,follow);py=mix(py,my,follow)
 }
 if(!paused||update)render?.(dt)
 dirty=false;raf=requestAnimationFrame(frame)
}
raf=requestAnimationFrame(frame)
onpagehide=ev=>{if(!ev.persisted){cancelAnimationFrame(raf);dispose?.()}}
