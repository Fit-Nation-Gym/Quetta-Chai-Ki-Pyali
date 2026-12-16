require('dotenv').config();
const express=require('express'),Database=require('better-sqlite3'),bcrypt=require('bcryptjs'),jwt=require('jsonwebtoken'),cron=require('node-cron'),crypto=require('crypto');
const E=process.env,TZ='Asia/Karachi';
if(!E.JWT_SECRET){console.error('Set JWT_SECRET in .env');process.exit(1)}
const db=new Database(E.DB_FILE||'data.db');db.pragma('journal_mode=WAL');
db.exec(`CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,username TEXT UNIQUE,name TEXT,pass TEXT,role TEXT,dept TEXT DEFAULT 'all',phone TEXT DEFAULT '',active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS recs(id INTEGER PRIMARY KEY,kind TEXT,ts INTEGER,date TEXT,by INTEGER,items TEXT,amount REAL,customer TEXT,phone TEXT,shop TEXT,dept TEXT,note TEXT,status TEXT DEFAULT 'new');`);
if(!db.prepare('SELECT 1 FROM users').get()){const pw=E.ADMIN_PASS||crypto.randomBytes(5).toString('hex');
db.prepare("INSERT INTO users(username,name,pass,role) VALUES(?,?,?,'admin')").run(E.ADMIN_USER||'owner','Owner',bcrypt.hashSync(pw,10));console.log('First admin created:',E.ADMIN_USER||'owner',E.ADMIN_PASS?'(password from .env)':pw)}
const today=()=>new Date().toLocaleDateString('en-CA',{timeZone:TZ});
const norm=p=>{p=String(p||'').replace(/\D/g,'');return p.startsWith('0')?'92'+p.slice(1):p};
const rs=n=>'Rs '+Math.round(n).toLocaleString('en-US');
async function wa(to,text){const n=norm(to);if(!n)return{ok:false,error:'no number'};const link='https://wa.me/'+n+'?text='+encodeURIComponent(text);
if(!E.WA_TOKEN||!E.WA_PHONE_ID)return{ok:false,link};
const body=E.WA_TEMPLATE?{messaging_product:'whatsapp',to:n,type:'template',template:{name:E.WA_TEMPLATE,language:{code:E.WA_LANG||'en'},components:[{type:'body',parameters:[{type:'text',text:text.replace(/\s*\n\s*/g,' | ')}]}]}}:{messaging_product:'whatsapp',to:n,type:'text',text:{body:text}};
try{const r=await fetch(`https://graph.facebook.com/v21.0/${E.WA_PHONE_ID}/messages`,{method:'POST',headers:{Authorization:'Bearer '+E.WA_TOKEN,'content-type':'application/json'},body:JSON.stringify(body)});return r.ok?{ok:true}:{ok:false,link,error:(await r.json()).error?.message}}catch(e){return{ok:false,link,error:String(e)}}}
const SYS=`You parse spoken or typed restaurant entries (Urdu, Roman Urdu or English) for Quetta Kaltoor, a Pakistani tea and paratha restaurant. Return ONLY JSON: {"records":[{"kind":"order|cash|expense|udhar|payment","customer":string,"phone":string,"shop":string,"items":[{"name":string,"qty":number}],"amount":number,"dept":"chai|kitchen|both","note":string}],"reply":string}. order = customer order to prepare (amount may be 0); cash = paid sale; expense = money spent; udhar = items taken on credit (capture customer, phone, shop/business, items, amount); payment = customer paying back credit. dept: chai for tea only, kitchen for food, both if mixed. reply = one short confirmation in the requested language.`;
async function parse(text,lang){const r=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'content-type':'application/json','x-api-key':E.ANTHROPIC_API_KEY,'anthropic-version':'2023-06-01'},body:JSON.stringify({model:E.MODEL||'claude-sonnet-5-5',max_tokens:1000,system:SYS+' Language for names, items and reply: '+(lang==='ur'?'Urdu script':'English')+'.',messages:[{role:'user',content:text}]})});
const j=await r.json();if(!r.ok)throw new Error(j.error?.message||'AI error');return JSON.parse(j.content.map(c=>c.text||'').join('').replace(/```json|```/g,'').trim())}
const auth=roles=>(q,s,n)=>{try{const t=jwt.verify((q.headers.authorization||'').slice(7),E.JWT_SECRET),u=db.prepare('SELECT * FROM users WHERE id=? AND active=1').get(t.id);if(!u)throw 0;if(roles&&!roles.includes(u.role))return s.status(403).json({error:'forbidden'});q.u=u;n()}catch(e){s.status(401).json({error:'login'})}};
const MG=['admin','manager'],pub=u=>({id:u.id,username:u.username,name:u.name,role:u.role,dept:u.dept,phone:u.phone});
const row=r=>({...r,items:JSON.parse(r.items||'[]')});
function owed(){const m={};db.prepare("SELECT * FROM recs WHERE kind IN('udhar','payment')").all().forEach(r=>{const k=r.phone||r.customer||'?',o=m[k]=m[k]||{key:k,name:'',phone:'',shop:'',bal:0};if(r.customer)o.name=r.customer;if(r.phone)o.phone=r.phone;if(r.shop)o.shop=r.shop;o.bal+=r.kind==='udhar'?r.amount:-r.amount});return Object.values(m).filter(o=>o.bal>0).sort((a,b)=>b.bal-a.bal)}
const orderMsg=(r,by)=>`🧾 New order / نیا آرڈر\n${JSON.parse(r.items||'[]').map(i=>(i.qty||1)+'× '+i.name).join('، ')}\n${r.customer?r.customer+(r.phone?' '+r.phone:'')+'\n':''}${r.amount?rs(r.amount)+'\n':''}By: ${by}`;
const remMsg=o=>`السلام علیکم ${o.name}، کوئٹہ کلتور ریسٹورنٹ کی طرف سے یاد دہانی: آپ کا باقی ادھار ${Math.round(o.bal)} روپے ہے۔ براہِ کرم جلد ادا کر دیں۔ جزاک اللہ۔\nAssalam o Alaikum ${o.name}, a reminder from Quetta Kaltoor: your pending balance is ${rs(o.bal)}. Please pay soon. JazakAllah.`;
async function notify(r,ids,by){const us=db.prepare('SELECT * FROM users WHERE active=1').all().filter(u=>Array.isArray(ids)?ids.includes(u.id):(u.dept==='all'||r.dept==='both'||u.dept===r.dept));const out=[];for(const u of us){const x=await wa(u.phone,orderMsg(r,by));out.push({name:u.name,ok:x.ok,link:x.link,error:x.error})}return out}
const hits={};const app=express();app.use(express.json({limit:'100kb'}));app.use(express.static('public'));
app.post('/api/login',(q,s)=>{const k=q.ip,h=hits[k]=(hits[k]||[]).filter(t=>Date.now()-t<6e5);if(h.length>=10)return s.status(429).json({error:'Too many tries'});h.push(Date.now());
const u=db.prepare('SELECT * FROM users WHERE username=? AND active=1').get(String(q.body.username||'').trim().toLowerCase());
if(!u||!bcrypt.compareSync(String(q.body.password||''),u.pass))return s.status(401).json({error:'Wrong username or password'});s.json({token:jwt.sign({id:u.id},E.JWT_SECRET,{expiresIn:'30d'}),user:pub(u)})});
app.get('/api/me',auth(),(q,s)=>s.json(pub(q.u)));
app.get('/api/team',auth(),(q,s)=>s.json(db.prepare('SELECT * FROM users WHERE active=1').all().map(pub)));
app.post('/api/staff',auth(['admin']),(q,s)=>{const b=q.body;try{const i=db.prepare('INSERT INTO users(username,name,pass,role,dept,phone) VALUES(?,?,?,?,?,?)').run(String(b.username).trim().toLowerCase(),b.name,bcrypt.hashSync(String(b.password),10),b.role,b.dept||'all',b.phone||'');s.json({id:i.lastInsertRowid})}catch(e){s.status(400).json({error:'Username already used'})}});
app.patch('/api/staff/:id',auth(['admin']),(q,s)=>{const b=q.body,id=+q.params.id;for(const f of['name','role','dept','phone','active'])if(b[f]!==undefined)db.prepare(`UPDATE users SET ${f}=? WHERE id=?`).run(b[f],id);if(b.password)db.prepare('UPDATE users SET pass=? WHERE id=?').run(bcrypt.hashSync(String(b.password),10),id);s.json({ok:1})});
app.post('/api/entry',auth(['admin','manager','waiter']),async(q,s)=>{try{const p=await parse(String(q.body.text||'').slice(0,1000),q.body.lang),out=[],sent=[],can=MG.includes(q.u.role);
for(const x of p.records||[]){if(['expense','payment'].includes(x.kind)&&!can){out.push({denied:x.kind});continue}
const i=db.prepare('INSERT INTO recs(kind,ts,date,by,items,amount,customer,phone,shop,dept,note) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(x.kind,Date.now(),today(),q.u.id,JSON.stringify(x.items||[]),+x.amount||0,x.customer||'',x.phone||'',x.shop||'',x.dept||'both',x.note||'');
const r=db.prepare('SELECT * FROM recs WHERE id=?').get(i.lastInsertRowid);out.push(row(r));if(x.kind==='order'&&q.body.notify!=='none')sent.push(...await notify(r,q.body.notify,q.u.name))}
s.json({records:out,reply:p.reply,sent})}catch(e){s.status(500).json({error:String(e.message||e)})}});
app.get('/api/recs',auth(),(q,s)=>{const f=q.query.from||today().slice(0,7)+'-01',t=q.query.to||today();s.json(db.prepare('SELECT * FROM recs WHERE date>=? AND date<=? ORDER BY ts DESC').all(f,t).map(row))});
app.patch('/api/recs/:id',auth(),(q,s)=>{db.prepare('UPDATE recs SET status=? WHERE id=?').run(q.body.status==='done'?'done':'new',+q.params.id);s.json({ok:1})});
app.delete('/api/recs/:id',auth(),(q,s)=>{const r=db.prepare('SELECT * FROM recs WHERE id=?').get(+q.params.id);if(!r||(!MG.includes(q.u.role)&&r.by!==q.u.id))return s.status(403).json({error:'forbidden'});db.prepare('DELETE FROM recs WHERE id=?').run(r.id);s.json({ok:1})});
app.post('/api/recs/:id/notify',auth(['admin','manager','waiter']),async(q,s)=>{const r=db.prepare('SELECT * FROM recs WHERE id=?').get(+q.params.id);s.json({sent:r?await notify(r,q.body.ids,q.u.name):[]})});
app.post('/api/pay',auth(MG),(q,s)=>{const b=q.body,a=+b.amount;if(!(a>0))return s.status(400).json({error:'amount'});db.prepare("INSERT INTO recs(kind,ts,date,by,items,amount,customer,phone,shop,dept,note) VALUES('payment',?,?,?,'[]',?,?,?,?,'both','')").run(Date.now(),today(),q.u.id,a,b.name||'',b.phone||'',b.shop||'');s.json({ok:1})});
app.get('/api/udhar',auth(MG),(q,s)=>s.json(owed()));
app.post('/api/remind',auth(MG),async(q,s)=>{const L=q.body.key?owed().filter(o=>o.key===q.body.key):owed(),sent=[];for(const o of L){const x=await wa(o.phone,remMsg(o));sent.push({name:o.name,ok:x.ok,link:x.link,error:x.error})}s.json({sent})});
app.get('/api/summary',auth(MG),(q,s)=>{const m=(q.query.month||today().slice(0,7)),R=db.prepare('SELECT * FROM recs WHERE date LIKE ?').all(m+'%'),days={};
R.forEach(r=>{const d=days[r.date]=days[r.date]||{date:r.date,sales:0,exp:0};if(['order','cash','udhar'].includes(r.kind))d.sales+=r.amount;if(r.kind==='expense')d.exp+=r.amount});
const D=Object.values(days).sort((a,b)=>b.date<a.date?-1:1),sum=k=>D.reduce((a,d)=>a+d[k],0),td=days[today()]||{sales:0,exp:0};
s.json({today:td,month:{sales:sum('sales'),exp:sum('exp')},pending:owed().reduce((a,o)=>a+o.bal,0),days:D})});
async function monthEnd(){const o=owed();if(!o.length)return;const txt=`📒 Month end: ${o.length} customers owe ${rs(o.reduce((a,x)=>a+x.bal,0))}. Open the app → Udhar.`;
for(const u of db.prepare("SELECT * FROM users WHERE active=1 AND role IN('admin','manager')").all())await wa(u.phone,txt);if(E.AUTO_REMIND==='1')for(const x of o)await wa(x.phone,remMsg(x))}
cron.schedule('0 9 * * *',()=>{const d=new Date(new Date().toLocaleString('en-US',{timeZone:TZ}));const t=new Date(d);t.setDate(d.getDate()+1);if(t.getDate()===1)monthEnd().catch(console.error)},{timezone:TZ});
app.listen(E.PORT||3000,()=>console.log('Running on port',E.PORT||3000));
