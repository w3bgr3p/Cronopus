customElements.define('tasker-history', class extends HTMLElement {
    average(rows, start, step) {
        const bins = Array.from({length:60},()=>[]);
        for (const row of rows) {
            if (row.time < start || row.time > start+60*step) continue;
            bins[Math.min(59,Math.floor((row.time-start)/step))].push(row);
        }
        return bins.map((bin,i) => {
            const good = bin.filter(r=>r.ok);
            const mean = key => {
                const values = good.map(r=>r[key]).filter(v=>Number.isFinite(v) && v>=0);
                return values.length ? values.reduce((sum,v)=>sum+v,0)/values.length : null;
            };
            return {
                time:start+(i+.5)*step, samples:good.length, failures:bin.length-good.length,
                ok:good.length>0, cpu_pct:mean('cpu_pct'), memory_mb:mean('memory_mb'),
                instances:mean('instances'), total_memory_mb:Math.max(0,...good.map(r=>r.total_memory_mb))
            };
        });
    }

    connectedCallback() {
        this.innerHTML = '<header><nav aria-label="Visible machines"></nav><small></small>' +
            '<select aria-label="History period">' +
            [[5,'5 min'],[15,'15 min'],[60,'1 hour'],[360,'6 hours'],[720,'12 hours'],[1440,'24 hours'],[2880,'48 hours']]
                .map(([n,label]) => '<option value="'+n+'">'+label+'</option>').join('') +
            '</select><button title="Refresh history" aria-label="Refresh history">↻</button></header>' +
            '<canvas role="img" aria-label="Machine CPU percent and RAM usage in GiB over time"></canvas><aside hidden></aside>';
        this.canvas = this.querySelector('canvas');
        this.tip = this.querySelector('aside');
        this.period = this.querySelector('select');
        this.period.value = localStorage.getItem('tasker.history.minutes') || '15';
        this.period.onchange = () => {
            localStorage.setItem('tasker.history.minutes', this.period.value);
            this.load();
        };
        this.querySelector('button').onclick = () => this.load();
        this.canvas.onpointermove = e => this.draw(e.offsetX);
        this.canvas.onpointerleave = () => this.draw();
        this.hiddenIds = hiddenOverviewNodes;
        this.resize = new ResizeObserver(() => this.draw());
        this.resize.observe(this.canvas);
        this.refresh = () => { if (!document.hidden) this.load(); };
        this.repaint = () => this.draw();
        document.addEventListener('themechange',this.repaint);
        document.addEventListener('visibilitychange',this.refresh);
        this.timer = setInterval(this.refresh,20000);
        this.load();
    }

    disconnectedCallback() {
        this.request?.abort();
        this.resize.disconnect();
        clearInterval(this.timer);
        document.removeEventListener('themechange',this.repaint);
        document.removeEventListener('visibilitychange',this.refresh);
    }

    async load() {
        this.request?.abort();
        const {signal} = this.request = new AbortController();
        const status = this.querySelector('small');
        const minutes = Number(this.period.value);
        const end = Date.now(), span = minutes*60000, start = end-span;
        // Re-read the tail so that late replies replace the incomplete last poll.
        const from = this.span===span && this.end<=end ? Math.max(start,this.end-60000) : start;
        const query = new URLSearchParams({node:'all', from:new Date(from).toISOString(),
            to:new Date(end).toISOString(), step_seconds:0, limit:5000});
        try {
            const groups = new Map();
            if (from>start) for (const [id,rows] of this.raw)
                groups.set(id,rows.filter(r=>r.time>=start && r.time<from));
            let latest = 0, failures = 0;
            do {
                const res = await fetch('/resource-history?' + query, {signal,cache:'no-store'});
                if (!res.ok) throw Error('HTTP ' + res.status);
                const page = await res.json();
                for (const row of page.rows) {
                    row.time = Date.parse(row.utc);
                    if (!groups.has(row.node)) groups.set(row.node,[]);
                    groups.get(row.node).push(row);
                }
                if (!page.next_cursor) break;
                query.set('cursor',page.next_cursor);
            } while (!signal.aborted);
            if (signal.aborted) return;
            this.raw = groups;
            this.end = end;
            this.span = span;
            this.step = Math.max(0,...Array.from(groups.values(),r=>r.length))>60 || minutes>=60 ? span/60 : 0;
            this.series = taskerServers().map(({id,name},i) => {
                const samples = groups.get(id || 'local') || [];
                latest = Math.max(latest,samples.at(-1)?.time || 0);
                failures += samples.filter(r=>!r.ok).length;
                const rows = this.step ? this.average(samples,start,this.step) : samples;
                const gaps = rows.slice(1).map((r,j)=>r.time-rows[j].time).sort((a,b)=>a-b);
                const cadence = gaps[Math.floor(gaps.length/2)] || 20000;
                const color = id ? ['cyan','green','purple','orange','blue'][(i-1)%5] : 'yellow';
                return {id,name:name.split(' (')[0],rows,color,gap:cadence*1.6};
            });
            const nav = this.querySelector('nav');
            nav.replaceChildren();
            for (const s of this.series) {
                const b = document.createElement('button');
                b.textContent = '━ ' + s.name;
                b.style.setProperty('--line','var(--'+s.color+',var(--accent))');
                b.setAttribute('aria-pressed',!this.hiddenIds.has(s.id));
                b.onclick = () => {
                    if (!this.hiddenIds.delete(s.id)) this.hiddenIds.add(s.id);
                    b.setAttribute('aria-pressed',!this.hiddenIds.has(s.id));
                    this.draw();
                    overviewSelectionChanged();
                };
                nav.append(b);
            }
            status.textContent = latest ? (failures ? failures+' failed · ' : '') +
                (this.step ? '60 intervals · '+(this.step>=60000 ? this.step/60000+' min' : this.step/1000+' s')+' average · ' : '')+
                'Last sample ' + new Date(latest).toLocaleTimeString() : 'No samples in this period';
            this.draw();
        } catch (err) {
            if (!signal.aborted) status.textContent = 'History unavailable · ' + err.message;
        }
    }

    draw(pointer) {
        const canvas = this.canvas, w = canvas.clientWidth, h = canvas.clientHeight;
        this.tip.hidden = true;
        if (!this.series || w < 120 || !h) return;
        const ratio = window.devicePixelRatio || 1;
        canvas.width = w*ratio;
        canvas.height = h*ratio;
        const ctx = canvas.getContext('2d');
        ctx.scale(ratio,ratio);
        const style = getComputedStyle(this);
        const color = key => style.getPropertyValue('--'+key).trim() || style.color;
        ctx.font = '10px ' + style.fontFamily;
        const left = 40, right = w-12, width = right-left;
        const x = t => right-(this.end-t)*width/this.span;
        const visible = this.series.filter(s=>!this.hiddenIds.has(s.id));
        const ram = Math.ceil(Math.max(1,...visible.map(s=>s.rows.reduce((v,r)=>
            Math.max(v,r.total_memory_mb/1024,r.memory_mb/1024),0)))/4)*4;
        function line(x1,y1,x2,y2,c) {
            ctx.strokeStyle = color(c);
            ctx.beginPath(); ctx.moveTo(x1,y1); ctx.lineTo(x2,y2); ctx.stroke();
        }
        for (const [cpu,top,max,label] of [[true,21,100,'CPU %'],[false,130,ram,'RAM GiB']]) {
            const y = n => top+78-78*n/max;
            ctx.textAlign = 'left';
            ctx.fillStyle = color('text');
            ctx.fillText(label,1,top-10);
            ctx.textAlign = 'right';
            ctx.lineWidth = 1;
            for (const tick of [0,.25,.5,.75,1]) {
                const yy = Math.round(y(tick*max))+.5;
                line(left,yy,right,yy,'border');
                ctx.fillStyle = color('text2');
                ctx.fillText(tick*max,left-7,yy+3);
            }
            for (const s of visible) {
                ctx.strokeStyle = ctx.fillStyle = color(s.color);
                ctx.lineWidth = 1.3;
                ctx.beginPath();
                let last = null;
                for (const r of s.rows) {
                    const v = cpu ? r.cpu_pct : r.memory_mb;
                    const xx = x(r.time);
                    if (r.failures || (!this.step && !r.ok)) {
                            ctx.fillStyle = color('red');
                            ctx.fillRect(xx-1,top+75,2,5);
                            ctx.fillStyle = color(s.color);
                    }
                    if (!r.ok || v == null || v < 0) {
                        last = null;
                        continue;
                    }
                    const yy = y(cpu ? v : v/1024);
                    if (!last || r.time-last > s.gap) {
                        ctx.moveTo(xx,yy);
                        ctx.fillRect(xx-1,yy-1,2,2);
                    } else ctx.lineTo(xx,yy);
                    last = r.time;
                }
                ctx.stroke();
            }
        }
        const ticks = Math.max(1,Math.min(8,Math.floor(width/100)));
        ctx.fillStyle = color('text2');
        for (let i=0; i<=ticks; i++) {
            const date = new Date(this.end-this.span*(1-i/ticks));
            ctx.textAlign = i===0 ? 'left' : i===ticks ? 'right' : 'center';
            ctx.fillText((this.span>=86400000 ? date.getDate()+' · ' : '')+
                date.toTimeString().slice(0,5),left+width*i/ticks,h-5);
        }
        if (!(pointer>=left && pointer<=right)) return;
        const target = this.end-this.span*(right-pointer)/width;
        ctx.lineWidth = 1;
        line(pointer,21,pointer,208,'text2');
        const index = this.step ? Math.min(59,Math.floor((pointer-left)*60/width)) : -1;
        const begin = this.end-this.span+index*this.step;
        const lines = [this.step ? new Date(begin).toLocaleString()+' – '+
            new Date(begin+this.step).toLocaleTimeString()+' · average' : new Date(target).toLocaleString()];
        for (const s of visible) {
            const r = this.step ? s.rows[index] : s.rows.reduce((a,b)=>!a || Math.abs(b.time-target)<Math.abs(a.time-target) ? b : a,null);
            const value = !r || Math.abs(r.time-target)>s.gap/2 || (this.step && !r.ok) ? '—' :
                !r.ok ? 'Failed · '+r.latency_ms+' ms · '+String(r.error).slice(0,60) :
                (r.cpu_pct==null || r.cpu_pct<0 ? '—' : r.cpu_pct.toFixed(1)+'%')+'  '+
                (r.memory_mb==null ? '—' : (r.memory_mb/1024).toFixed(1)+' GiB')+'  '+
                (this.step ? r.instances?.toFixed(1) : r.instances)+' inst';
            lines.push(s.name+'   '+value+(this.step && r.ok ? ' · '+r.samples+' samples' : '')+
                (r?.failures ? ' · '+r.failures+' failed' : ''));
        }
        this.tip.textContent = lines.join('\n');
        this.tip.hidden = false;
        this.tip.style.top = this.canvas.offsetTop+24+'px';
        this.tip.style.left = Math.max(0,pointer>w/2 ? pointer-this.tip.offsetWidth-8 : pointer+20)+'px';
    }
});
