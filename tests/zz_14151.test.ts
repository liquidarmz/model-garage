import {it} from 'vitest'; import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {loadModelItems} from '/home/user/model-garage/src/core/loaders';
import {Planner,rank,score} from '/home/user/model-garage/src/core/planner'; import {PRINTERS} from '/home/user/model-garage/src/core/printers';
const F=process.env.F!,PR=(process.env.P??'bambu-p2s').split(','),OUT=process.env.OUT;
it('p',async()=>{const b=readFileSync(`/root/w/real/${F}.3mf`);let t=Date.now();const T=()=>{const d=((Date.now()-t)/1000).toFixed(1)+'s';t=Date.now();return d};const its=await loadModelItems(F+'.3mf',b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength) as ArrayBuffer);const o=[`${F} load ${T()}`];
const P=new Planner();const s=await P.open(its,F);o.push(`open ${T()} ${s.rejoin.state}: ${s.rejoin.note} seams ${s.rejoin.seams} madeFor ${s.madeFor} palette ${s.palette.length} ${s.pieces.map(p=>p.name.slice(0,18)+':'+p.size.map(v=>v.toFixed(0)).join('x')).join(' ')}`);
for(const id of PR){const pr=PRINTERS.find(p=>p.id===id)!;const pl=await P.plans(pr);o.push(`-- ${id} ${T()}`);for(const p of rank(pl,'balanced')){const q=p.totals;o.push(`${score(p,'balanced').toFixed(1)} ${p.kind} | ${p.title} | ${q.hours.toFixed(2)}h model ${q.model.toFixed(0)} sup ${q.support.toFixed(0)} waste ${q.waste.toFixed(0)} swaps ${q.swaps} plates ${q.plates} seams ${q.seams} x${p.scale} | ${p.summary} | + ${p.why.join(' ')} | - ${p.cautions.join(' ')}`);
if(OUT){mkdirSync(OUT,{recursive:true});writeFileSync(`${OUT}/${id}_${F}_${p.kind}.3mf`,await P.export(p,pr));writeFileSync(`${OUT}/${id}_${F}_${p.kind}.json`,JSON.stringify({plates:p.plates,totals:q}))}}
if(OUT)o.push('export '+T())}
console.log(o.join('\n'))});
