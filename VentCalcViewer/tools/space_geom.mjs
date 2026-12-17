import * as W from 'web-ifc'; import fs from 'fs';
const api=new W.IfcAPI(); await api.Init();
const m=api.OpenModel(new Uint8Array(fs.readFileSync(process.argv[2])));
function geom(id){let mn=[1e9,1e9,1e9],mx=[-1e9,-1e9,-1e9],area=0,ok=false;
 api.StreamMeshes(m,[id],mesh=>{const g=mesh.geometries;for(let i=0;i<g.size();i++){const pg=g.get(i);const geo=api.GetGeometry(m,pg.geometryExpressID);
  const v=api.GetVertexArray(geo.GetVertexData(),geo.GetVertexDataSize()),ix=api.GetIndexArray(geo.GetIndexData(),geo.GetIndexDataSize());const T=pg.flatTransformation;
  const P=j=>{const x=v[j*6],y=v[j*6+1],z=v[j*6+2];return [T[0]*x+T[4]*y+T[8]*z+T[12],T[1]*x+T[5]*y+T[9]*z+T[13],T[2]*x+T[6]*y+T[10]*z+T[14]];};
  for(let j=0;j<v.length/6;j++){const p=P(j);for(let k=0;k<3;k++){mn[k]=Math.min(mn[k],p[k]);mx[k]=Math.max(mx[k],p[k]);}ok=true;}
  for(let t=0;t<ix.length;t+=3){const a=P(ix[t]),b=P(ix[t+1]),c=P(ix[t+2]);const u=[b[0]-a[0],b[1]-a[1],b[2]-a[2]],w=[c[0]-a[0],c[1]-a[1],c[2]-a[2]];
   const n=[u[1]*w[2]-u[2]*w[1],u[2]*w[0]-u[0]*w[2],u[0]*w[1]-u[1]*w[0]];const L=Math.hypot(...n);if(L>0&&n[1]/L<-0.9)area+=L/2;}}});
 return ok?{mn,mx,area}:null;}
const out={spaces:[],equips:[]};
const sp=api.GetLineIDsWithType(m,W.IFCSPACE);
for(let i=0;i<sp.size();i++){const id=sp.get(i),l=api.GetLine(m,id),g=geom(id);out.spaces.push({id,number:l.Name?.value,name:l.LongName?.value,...g});}
for(const T of [W.IFCFLOWMOVINGDEVICE,W.IFCENERGYCONVERSIONDEVICE]){const s=api.GetLineIDsWithType(m,T);for(let i=0;i<s.size();i++){const id=s.get(i),l=api.GetLine(m,id),g=geom(id);if(!g)continue;
 const c=[0,1,2].map(k=>(g.mn[k]+g.mx[k])/2);
 const r=out.spaces.filter(x=>x.mn&&[0,2].every(k=>c[k]>=x.mn[k]-0.05&&c[k]<=x.mx[k]+0.05)&&c[1]>=x.mn[1]-0.5&&c[1]<=x.mn[1]+4.1).sort((a,b)=>a.area-b.area)[0];
 out.equips.push({id,type:l.ObjectType?.value,room:r?r.number:null});}}
fs.writeFileSync(process.argv[3],JSON.stringify(out));
console.log(out.spaces.length,out.equips.length,out.equips.filter(e=>e.room).length);
