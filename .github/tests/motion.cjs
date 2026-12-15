const {chromium}=require('playwright')
const assert=require('node:assert/strict')
;(async()=>{
 const browser=await chromium.launch({channel:'chrome',args:['--enable-unsafe-swiftshader']})
 try{
 for(const [width,height] of [[1280,720],[390,844]]){
  const page=await browser.newPage({viewport:{width,height},locale:'ru-RU'})
  const errors=[]
  page.on('pageerror',e=>errors.push(String(e)))
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
  await page.goto('http://127.0.0.1:8080/')
  await page.waitForFunction(()=>document.querySelector('#fallback').hidden)
  const capture=name=>page.screenshot({path:'motion/'+width+'-'+name+'.png'})
  await capture('start')
  await page.click('#download')
  await page.waitForFunction(()=>p>.32)
  await capture('moving')
  await page.waitForFunction(()=>p>2.99)
  await capture('end')
  await page.click('.brand')
  await page.waitForFunction(()=>p<2.1)
  await page.mouse.wheel(0,-height)
  await page.waitForFunction(()=>!journey && Math.abs(p-scrollY/innerHeight)<.002)
  await page.click('button[lang=en]')
  for(const n of [1,1.58,2,2.4,0]){
   await page.evaluate(n=>window.scrollTo(0,innerHeight*n),n)
   await page.waitForFunction(n=>Math.abs(p-n)<.003,n)
   await capture(String(n))
  }
  assert.deepEqual(errors,[])
  await page.close()
 }
 }finally{await browser.close()}
})()
