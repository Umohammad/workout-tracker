// V2 is a pure, deterministic replay engine. See docs/MUSCLE_LEVELS_V2.md.
// Keep the JS implementation portable for offline calibration with Node.
export function muscleLevelsV2(data,now){
  const H=3600000,D=24*H, names=['Chest','Back','Shoulders','Biceps','Triceps','Legs','Glutes','Core'], targets={Chest:6,Back:6,Shoulders:5,Biceps:4,Triceps:4,Legs:6,Glutes:3,Core:3};
  const finite=x=>typeof x==='number'&&Number.isFinite(x), arr=x=>Array.isArray(x)?x:[], clamp=(x,a,b)=>Math.max(a,Math.min(b,x)), sum=a=>a.reduce((s,x)=>s+x,0);
  const target=m=>{const x=data?.settings?.muscleWeeklyTargets?.[m];return finite(x)?clamp(Math.round(x),1,30):targets[m]};
  const states=Object.fromEntries(names.map(m=>[m,{xp:0,peak:0,bar:0,neglect:0,lost:0,last:null,empty:null,at:null,week:[],trainingXP:0,progressionXP:0,rebuildXP:0,milestones:[],levelUps:[]}]));
  const exs=new Map(arr(data?.exercises).filter(e=>e&&typeof e.id==='string').map(e=>[e.id,e])), histories=new Map(), seen=new Set();
  const muscles=e=>{if(e.muscleGroup==='Full Body')return [['Legs',.5],['Back',.5],['Glutes',.5],['Core',.25]];if(!names.includes(e.muscleGroup))return []; const out=[[e.muscleGroup,1]];if(e.muscleGroup==='Legs'&&/\b(squat|rdl|romanian deadlift|deadlift|lunge|step[ -]?up|leg press)\b/i.test(e.name??''))out.push(['Glutes',.5]);return out};
  const level=x=>{let l=1,cost=200;while(x>=cost){x-=cost;l++;cost=200+40*(l-1)}return {level:l,xpIntoLevel:x,xpForLevel:cost,progress:x/cost}};
  const tier=n=>n<7?[7,.005]:n<14?[14,.0075]:[Infinity,.01];
  const advance=(s,t)=>{if(s.at===null){s.at=t;return}if(t<=s.at)return;let days=(t-s.at)/D,from=s.at;s.at=t;
    if(s.bar>0){const drain=Math.min(days,s.bar*7);s.bar=Math.max(0,s.bar-drain/7);days-=drain;from+=drain*D;if(s.bar<1e-10){s.bar=0;s.empty=from}}
    while(days>1e-10){const [until,r]=tier(s.neglect),span=Math.min(days,until-s.neglect);if(!(span>0))break;const k=-Math.log1p(-r),floor=.5*s.peak,threshold=10/k;
      let x=s.xp,remaining=span;if(x>threshold){const dt=Math.min(remaining,(x-threshold)/10);x-=10*dt;remaining-=dt}if(remaining>0)x*=Math.exp(-k*remaining);x=Math.max(floor,x);s.lost+=Math.max(0,s.xp-x);s.xp=x;s.neglect+=span;days-=span}
  };
  const grant=(s,amount,kind,t)=>{if(!(amount>0))return;const before=level(s.xp).level;let bonus=0;
    if(kind==='training'){s.trainingXP+=amount;if(s.xp<s.peak){const rebuild=Math.min(amount,(s.peak-s.xp)/1.5);bonus=.5*rebuild;s.rebuildXP+=bonus}}
    else s.progressionXP+=amount;
    s.xp+=amount+bonus;s.peak=Math.max(s.peak,s.xp);const after=level(s.xp).level;for(let l=before+1;l<=after;l++)s.levelUps.push({level:l,at:t,kind})};
  const credit=r=>r>=.85?1:r<=.5?0:Math.pow((r-.5)/.35,1.5);
  const band=(x,b)=>x<b[0]?1:x<b[1]?.5:.2;
  const marginal=(session,weekly,c)=>{let result=0;while(c>1e-10){const n=Math.min(c,...[8,12].filter(x=>x>session+1e-10).map(x=>x-session),...[12,16].filter(x=>x>weekly+1e-10).map(x=>x-weekly));result+=n*Math.min(band(session+1e-10,[8,12]),band(weekly+1e-10,[12,16]));session+=n;weekly+=n;c-=n}return result};
  const sessionTime=s=>{const valid=/^\d{4}-\d{2}-\d{2}$/.test(s.date??'');const noon=valid?Date.parse(s.date+'T12:00:00Z')-(finite(s.utcOffsetMin)?s.utcOffsetMin:0)*60000:NaN;return finite(s.startedAt)&&(!finite(noon)||Math.abs(s.startedAt-noon)<=36*H)?s.startedAt:finite(noon)?noon:null};
  const sessions=arr(data?.sessions).filter(s=>s&&arr(s.entries).length).filter(s=>{if(!s.id)return true;if(seen.has(s.id))return false;seen.add(s.id);return true}).map(s=>({s,at:sessionTime(s)})).filter(x=>x.at!==null&&x.at<=now).sort((a,b)=>a.at-b.at);
  for(const {s,at} of sessions){
    const sets=[];let order=0;
    for(const en of s.entries){const e=exs.get(en?.exerciseId);if(!e||!muscles(e).length)continue;const round=en.goalKind==='interval';
      for(const [row,drop] of [[en,false],...arr(en.drops).filter(Boolean).map(d=>[d,true])]){
        const weight=finite(row.weight)&&row.weight>0?row.weight:0;
        arr(row.reps).forEach((reps,i)=>{const idx=order++;if(!finite(reps)||reps<=0)return;const stamp=arr(row.setTimes)[i],t=finite(stamp)&&stamp>=at-12*H&&stamp<=at+36*H?stamp:at;if(t>now)return;
          const track=e.id+(round?(weight?'|round-w':'|round-0'):e.type==='calisthenics'?'|bw':weight?'|w':'|0');
          const bw=data?.settings?.unit==='kg'?70:150,load=e.type==='calisthenics'?bw+weight:weight||1;
          const score=round?weight:load*(1+Math.min(reps,20)/30);
          const milestoneScore=load*(1+Math.min(reps,12)/30);
          const seconds=en.intervalSpec?.activeSec??e.goal?.activeSec??45;
          sets.push({e,weight,reps,round,drop,track,score,milestoneScore,seconds,t,idx,timed:finite(stamp)&&stamp===t})})
      }
    }
    sets.sort((a,b)=>a.t-b.t||a.idx-b.idx);
    const bests=new Map(), sessionVolume=new Map(), candidates=new Map(), priorCount=new Map();
    for(const x of sets){
      const h=histories.get(x.track)??{bests:[],contexts:new Map()};
      const running=Math.max(bests.get(x.track)??0,x.score);bests.set(x.track,running);
      const reference=Math.max(running,...h.bests.filter(b=>b.t>=at-120*D).map(b=>b.best));
      let c=x.round?clamp(finite(x.seconds)?x.seconds/45:1,.4,1.2)*(x.weight&&reference?credit(x.score/reference):1):reference?credit(x.score/reference):0;
      // A drop is still only a proxy for effort; retain the modest historical floor.
      if(x.drop)c=Math.max(c,.5);
      const primary=x.e.muscleGroup, prior=priorCount.get(primary)??0;
      // Compare first two main sets in a similar fatigue context; cap rep-based e1RM at 12
      // and exclude ambiguous zero load, intervals, drop sets, and high-rep strength estimates.
      if(!x.round&&!x.drop&&(x.weight>0||x.e.type==='calisthenics')&&x.reps>=3&&x.reps<=15&&names.includes(primary)){
        let cand=candidates.get(x.track);
        if(!cand){cand={values:[],context:x.timed?Math.min(2,Math.floor(prior/3)):'unknown',muscle:primary,name:x.e.name};candidates.set(x.track,cand)}
        if(cand.values.length<2)cand.values.push(x.milestoneScore)
      }
      for(const [m,share] of muscles(x.e)){
        const st=states[m], raw=c*share;advance(st,x.t);
        st.week=st.week.filter(v=>v.t>x.t-7*D);const weekly=sum(st.week.map(v=>v.credit)),before=sessionVolume.get(m)??0;
        const rewarded=marginal(before,weekly,raw);sessionVolume.set(m,before+raw);st.week.push({t:x.t,credit:raw});
        grant(st,10*rewarded,'training',x.t);
        if(raw>0){st.last=x.t;st.bar=Math.min(1,st.bar+.5*raw);st.empty=null;if(st.bar>=1-1e-9){st.bar=1;st.neglect=0}}
        priorCount.set(m,(priorCount.get(m)??0)+1)
      }
    }
    for(const [track,best] of bests){
      const h=histories.get(track)??{bests:[],contexts:new Map()};h.bests=h.bests.filter(b=>b.t>=at-120*D);h.bests.push({t:at,best});
      const c=candidates.get(track);
      if(s.finished&&c&&c.values.length===2){
        const value=sum(c.values)/2, context=String(c.context), key=context;
        const old=h.contexts.get(key)??{baseline:0,pending:null,exposures:0};
        const st=states[c.muscle], t=Math.max(...sets.map(x=>x.t));
        // The first two exposures establish a high-water baseline; a new peak must repeat
        // within 56 days in the same context to count. Unknown timing is its own context.
        if(old.exposures<2){old.baseline=Math.max(old.baseline,value);old.pending=null}
        else if(value>=old.baseline*1.035){
          if(old.pending&&at>old.pending.at&&at-old.pending.at<=56*D&&value>=old.pending.value*.98){
            const priorBest=old.baseline;old.baseline=Math.max(old.baseline,Math.min(value,old.pending.value));old.pending=null;
            if(!st.milestones.some(m=>m.at>t-28*D)&&st.xp>=st.peak-1e-8){
              advance(st,t);if(st.xp>=st.peak-1e-8){grant(st,20,'progression',t);st.milestones.push({exercise:c.name,at:t,xp:20,improvement:(old.baseline/priorBest-1),context})}
            }
          }else old.pending={value,at}
        }else if(old.pending&&at-old.pending.at>56*D)old.pending=null;
        old.exposures++;h.contexts.set(key,old)
      }
      histories.set(track,h)
    }
  }
  const result=names.map(m=>{const s=states[m];advance(s,now);s.week=s.week.filter(v=>v.t>now-7*D);
    const hoursLeft=s.bar*168,atFloor=s.peak>0&&s.xp<=.5*s.peak+1e-9,status=s.last===null?'untrained':s.bar<=0?(atFloor?'at_floor':'decaying'):hoursLeft>120?'fresh':hoursLeft>=72?'ready':hoursLeft>=24?'due':'at_risk';
    const rate=tier(s.neglect)[1],daily=atFloor?0:Math.min(Math.max(0,s.xp-.5*s.peak),10,s.xp*rate),effectiveSets7d=sum(s.week.map(v=>v.credit)),weeklyTarget=target(m);
    return {muscle:m,...level(s.xp),xp:s.xp,peakXp:s.peak,rebuilding:s.xp<s.peak-1e-6,bar:s.bar,hoursLeft,status,lastTrainedAt:s.last,effectiveSets7d,sets7d:s.week.length,lossRatePerDay:status==='decaying'&&s.xp>0?daily/s.xp:0,atFloor,xpLostToDecay:s.lost,decayStartsAt:s.last===null?null:s.bar>0?now+hoursLeft*H:s.empty,neglectDays:s.neglect,nextLossRatePerDay:s.xp>0?daily/s.xp:0,xpLossPerDayIfNeglected:daily,weeklyTarget,weeklyRemaining:Math.max(0,weeklyTarget-effectiveSets7d),trainingXP:s.trainingXP,progressionXP:s.progressionXP,rebuildXP:s.rebuildXP,milestones:s.milestones,levelUps:s.levelUps}
  });
  const attention=result.filter(m=>m.status==='decaying'||(m.bar>0&&m.hoursLeft<=48)).sort((a,b)=>(a.status==='decaying'?-1-a.neglectDays:a.hoursLeft)-(b.status==='decaying'?-1-b.neglectDays:b.hoursLeft));
  return {version:2,asOf:now,muscles:result,attention};
}
