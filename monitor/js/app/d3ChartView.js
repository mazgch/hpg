/*
 * Copyright 2022 by Michael Ammann (@mazgch)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
    http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

"use strict";

import { Track } from '../core/track.js';
import { FieldsReg } from '../core/fieldsReg.js';
import { def, formatDateTime, setAlpha } from '../core/utils.js';
import { Statistics } from '../core/statistics.js';
export class D3ChartView {
    constructor(container, fieldSelect, modeSelect, d3 = globalThis.d3) {
        if (!d3?.zoom || !d3?.brush) {
            throw new Error('D3 v7 full bundle required');
        }
        this.#container = container;
        this.#fieldSelect = fieldSelect;
        this.#modeSelect = modeSelect;
        this.#d3 = d3;
        this.#datasets = [];
        this.#layout.margin = { top: 12, right: 44, bottom: 48, left: 76 };
        this.#lifecycle.abort = new AbortController();
        const listen = (el, event, fn) => el.addEventListener(event, fn, { signal: this.#lifecycle.abort.signal });
        this.#chartModeButtons = [...document.querySelectorAll('#chart_modes .overlay_button')];
        this.#chartModeButtons.forEach(button => listen(button, 'click', e => {
            e.preventDefault();
            e.stopPropagation();
            this.setMode(button.getAttribute('value'));
            this.configChange();
        }));
        for (const field of Track.EPOCH_FIELDS.filter(f => !D3ChartView.FIELDS_HIDDEN.includes(f))) {
            if (![...fieldSelect.options].some(o => o.value === field)) {
                fieldSelect.add(new Option(FieldsReg[field]?.name || field, field));
            }
        }
        fieldSelect.value = 'msl';
        listen(fieldSelect, 'change', () => {
            this.configChange();
            this.#emit('field', fieldSelect.value);
        });
        listen(modeSelect, 'change', () => {
            this.setMode(modeSelect.value);
            this.configChange();
        });
        // Preserve the original canvas ID and event target. SVG is a sibling overlay.
        this.#lifecycle.originalCanvas = container.tagName === 'CANVAS';
        this.#draw.root = document.createElement('div');
        Object.assign(this.#draw.root.style, {
            position: 'relative',
            width: '100%',
            height: '100%',
            minHeight: '0',
            overflow: 'hidden'
        });
        if (this.#lifecycle.originalCanvas) {
            this.#lifecycle.originalStyle = container.getAttribute('style');
            container.before(this.#draw.root);
            this.#draw.root.append(container);
            this.#draw.canvas = container;
        } else {
            container.append(this.#draw.root);
            this.#draw.canvas = document.createElement('canvas');
            this.#draw.root.append(this.#draw.canvas);
        }
        Object.assign(this.#draw.canvas.style, {
            position: 'absolute',
            inset: '0',
            width: '100%',
            height: '100%',
            pointerEvents: 'none'
        });
        this.#draw.ctx = this.#draw.canvas.getContext('2d');
        this.#draw.legend = d3.select(this.#draw.root)
            .append('div')
            .style('position', 'absolute')
            .style('top', '0')
            .style('left', '0')
            .style('right', '0')
            .style('display', 'flex')
            .style('flex-wrap', 'wrap')
            .style('justify-content', 'center')
            .style('gap', '4px 12px')
            .style('font', '10px sans-serif')
            .style('pointer-events', 'none');
        this.#draw.svg = d3.select(this.#draw.root)
            .append('svg')
            .style('position', 'absolute')
            .style('inset', '0')
            .style('width', '100%')
            .style('height', '100%')
            .style('touch-action', 'none');
        this.#draw.plot = this.#draw.svg.append('g');
        this.#draw.gx = this.#draw.plot.append('g');
        this.#draw.gy = this.#draw.plot.append('g');
        this.#draw.xlabel = this.#draw.plot.append('text')
            .attr('text-anchor', 'middle')
            .attr('fill', 'currentColor')
            .attr('font-size', 11);
        this.#draw.ylabel = this.#draw.plot.append('text')
            .attr('text-anchor', 'middle')
            .attr('fill', 'currentColor')
            .attr('font-size', 11);
        this.#draw.annotations = this.#draw.plot.append('g').attr('pointer-events', 'none');
        this.#draw.dot = this.#draw.plot.append('circle')
            .attr('r', 5)
            .attr('stroke-width', 1)
            .attr('pointer-events', 'none')
            .attr('display', 'none');
        this.#draw.overlay = this.#draw.plot.append('rect')
            .attr('fill', 'transparent')
            .style('cursor', 'crosshair');
        this.#draw.brushLayer = this.#draw.plot.append('g');
        this.#draw.tooltip = d3.select(this.#draw.root)
            .append('div')
            .style('position', 'absolute')
            .style('pointer-events', 'none')
            .style('display', 'none')
            .style('white-space', 'pre-line')
            .style('font', '10px sans-serif')
            .style('background', 'rgba(245,245,245,.9)')
            .style('color', '#000')
            .style('border', '1px solid #888')
            .style('padding', '5px');
        this.#layout.x = d3.scaleLinear();
        this.#layout.y = d3.scaleLinear();
        this.#interaction.zoom = d3.zoom().scaleExtent([1e-6, 1e6]).clickDistance(4)
            .filter(e => e.type === 'wheel'
                    ? e.shiftKey
                    : e.type === 'mousedown'
                    ? !e.shiftKey && e.button === 0
                    : e.type !== 'dblclick')
            .on('start', () => {
            this.#interaction.hover = null;
            this.#drawAnnotations();
        })
            .on('zoom', e => {
            if (this.#interaction.rebasing) {
                return;
            }
            this.#interaction.fitted = this.#interaction.fitted &&
                e.transform.k === 1 && e.transform.x === 0 && e.transform.y === 0;
            this.#layout.x.domain(e.transform.rescaleX(this.#layout.baseX).domain());
            this.#layout.y.domain(e.transform.rescaleY(this.#layout.baseY).domain());
            this.#schedule();
        });
        this.#draw.overlay.call(this.#interaction.zoom).on('dblclick.zoom', null)
            .on('pointermove.inspect', e => {
            if (!e.buttons) {
                this.#inspect(e);
            }
        })
            .on('pointerleave.inspect', () => {
            this.#interaction.hover = null;
            this.#drawAnnotations();
        })
            .on('click.inspect', e => {
            if (e.defaultPrevented || e.shiftKey) {
                return;
            }
            this.#inspect(e);
            if (this.#interaction.hover?.point.epoch) {
                this.#emit('epoch', this.#interaction.hover.point.epoch);
            }
        });
        // Capture Shift-drag on the same overlay; independent X/Y domains.
        this.#draw.overlay.on('pointerdown.box', e => this.#startBox(e));
        this.chart = {
            data: { datasets: this.#datasets },
            update: () => this.#schedule(),
            resetZoom: () => this.resetZoom()
        };
        this.#lifecycle.resizeObserver = new ResizeObserver(() => this.#resize());
        this.#lifecycle.resizeObserver.observe(this.#draw.root);
        this.configChange();
        this.#resize();
    }

    // ===== Public API =====
    addDataset(track) {
        const dataset = { track, data: [], hidden: track.mode === Track.MODE_HIDDEN };
        this.#datasets.push(dataset);
        track.dataset = dataset;
    }
    removeDataset(track) {
        const i = this.#datasets.indexOf(track.dataset);
        if (i >= 0) {
            this.#datasets.splice(i, 1);
        }
        delete track.dataset;
        this.#interaction.hover = null;
        this.#schedule();
    }
    updateDataset(track) {
        if (track.dataset) {
            this.calcDataset(track.dataset);
            this.resetZoom();
        }
    }
    setTime(datetime) {
        if (!this.#isTime) {
            return;
        }

        this.#interaction.datetime = datetime;
        if (this.#interaction.fitted) {
            this.#drawAnnotations();
            return;
        }

        const { x, y } = this.#layout;
        const values = [];

        if (Number.isFinite(datetime)) {
            for (const ds of this.#datasets) {
                if (ds.hidden) {
                    continue;
                }
                // The playback cursor can land between recorded samples.
                let nearest;
                let distance = Infinity;
                for (const point of ds.data) {
                    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
                        continue;
                    }
                    const offset = Math.abs(point.x - datetime);
                    if (offset < distance) {
                        nearest = point;
                        distance = offset;
                        if (offset === 0) {
                            break;
                        }
                    }
                }
                if (nearest) {
                    values.push(nearest.y);
                }
            }
        }

        const changedX = this.#panToValues(x, [datetime]);
        const [ymin, ymax] = y.domain();
        const changedY = values.some(value => value < ymin || value > ymax) &&
            this.#panToValues(y, values);

        if (changedX || changedY) {
            this.#rebase();
            this.#schedule();
        } else {
            this.#drawAnnotations();
        }
    }
    setField(field) {
        if ([...this.#fieldSelect.options].some(o => o.value === field)) {
            this.#fieldSelect.value = field;
        }
    }
    setMode(mode) {
        if ([...this.#modeSelect.options].some(o => o.value === mode)) {
            this.#modeSelect.value = mode;
        }
        this.#chartModeButtons.forEach(b => b.classList.toggle('selected', b.getAttribute('value') === this.#mode));
    }
    configChange() {
        this.#datasets.forEach(ds => this.calcDataset(ds));
        this.resetZoom();
    }
    resetZoom() {
        let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
        for (const ds of this.#datasets) {
            if (!ds.hidden) {
                for (const p of ds.data) {
                    if (Number.isFinite(p.x)) {
                        xmin = Math.min(xmin, p.x);
                        xmax = Math.max(xmax, p.x);
                    }
                    if (Number.isFinite(p.y)) {
                        ymin = Math.min(ymin, p.y);
                        ymax = Math.max(ymax, p.y);
                    }
                }
            }
        }
        if (this.#category) {
            if (this.#isTime) {
                [ymin, ymax] = [-1, this.#category.length];
            } else {
                [xmin, xmax] = [-1, this.#category.length];
            }
        }
        if (!this.#isTime && this.#mode !== 'Fourier (dB)') {
            ymin = 0;
        }
        if (this.#mode === 'CDF') {
            ymax = 1;
        }
        const domain = (a, b) => !Number.isFinite(a) || !Number.isFinite(b) || a > b
                ? [0, 1]
                : a === b
                ? [a - (Math.abs(a) * 1e-9 || 1), b + (Math.abs(b) * 1e-9 || 1)]
                : [a, b];
        this.#layout.x.domain(domain(xmin, xmax));
        this.#layout.y.domain(domain(ymin, ymax));
        this.#interaction.fitted = true;
        this.#interaction.hover = null;
        this.#rebase();
        this.#schedule();
    }
    destroy() {
        this.#lifecycle.abort.abort();
        this.#lifecycle.resizeObserver.disconnect();
        if (this.#lifecycle.frame) {
            cancelAnimationFrame(this.#lifecycle.frame);
        }
        this.#draw.overlay.on('.zoom', null);
        if (this.#lifecycle.originalCanvas) {
            this.#draw.root.before(this.#container);
            if (this.#lifecycle.originalStyle === null) {
                this.#container.removeAttribute('style');
            } else {
                this.#container.setAttribute('style', this.#lifecycle.originalStyle);
            }
        }
        this.#draw.root.remove();
    }

    // ===== Save Restore API =====
    fromJson(json) {
        if (typeof json.field === 'string') {
            this.setField(json.field);
        }
        if (typeof json.mode === 'string') {
            this.setMode(json.mode);
        }
        this.configChange();
    }
    toJson(json) {
        json.field = this.#fieldSelect.value;
        json.mode = this.#mode;
    }

    // ===== Internals =====
    calcDataset(ds) {
        const { track } = ds, category = this.#category, mode = this.#mode;
        let sum = 0, last;
        let data = track.epochs.filter(e => e.selTime).map(epoch => {
            let v = epoch.fields[this.#fieldSelect.value];
            if (!epoch.timeValid || (track.mode !== Track.MODE_ANYFIX && !epoch.fixGood) || !def(v)) {
                last = undefined;
                return { x: null, y: null, epoch };
            }
            if (category) {
                v = category.indexOf(String(v));
                if (v < 0) {
                    v = null;
                }
            }
            sum += v;
            const delta = Number.isFinite(last) ? v - last : null;
            last = v;
            const y = mode === 'Cumulative'
                    ? (category
                    ? null
                    : Number(this.#field.format(sum)))
                    : mode === 'Derivative'
                    ? (category || delta === null
                    ? null
                    : Number(this.#field.format(delta)))
                    : v;
            return { x: epoch.datetime, y, epoch };
        });
        const valid = data.filter(p => Number.isFinite(p.y));
        const s = ds.stats = new Statistics(valid.map(p => p.y));
        if (!this.#isTime) {
            if (category) {
                data = mode === 'Histogram' ? s.histogram2() : [];
            } else {
                switch (mode) {
                    case 'CDF':
                        data = s.cdf(512);
                        break;
                    case 'Histogram':
                        data = s.histogram(512);
                        break;
                    case 'Histogram (FD)':
                        data = s.histogram();
                        break;
                    case 'Kernel density':
                        data = s.kde();
                        break;
                    case 'Fourier':
                    case 'Fourier (dB)':
                        data = s.fft(valid.map(p => p.x / 1000), { linear: mode === 'Fourier' });
                        break;
                    default: data = [];
                }
            }
            data = (data || [])
                .map(p => ({ x: category ? p.x : Number(this.#xFormat(p.x)), y: Number(this.#yFormat(p.y)) }));
        }
        ds.data = data;
        ds.hidden = !data.length || track.mode === Track.MODE_HIDDEN;
    }
    get #mode() {
        return this.#modeSelect.value;
    }
    get #field() {
        return FieldsReg[this.#fieldSelect.value] || {};
    }
    get #category() {
        return this.#field.map ? Object.keys(this.#field.map) : null;
    }
    get #isTime() {
        return D3ChartView.CHARTS_TIME.includes(this.#mode);
    }
    get #isFreq() {
        return D3ChartView.CHARTS_FREQ.includes(this.#mode);
    }
    #emit(name, detail) {
        this.#container.dispatchEvent(new CustomEvent(name, { detail }));
    }
    #fieldFormat(v) {
        return this.#category ? this.#category[Math.round(v)] ?? '' : this.#field.format?.(v) ?? String(v);
    }
    #xFormat(v) {
        return this.#isTime ? formatDateTime(v) : this.#isFreq ? Number(v.toFixed(7)) : this.#fieldFormat(v);
    }
    #yFormat(v) {
        return this.#isTime ? this.#fieldFormat(v) : Number(v.toFixed(this.#isFreq ? 7 : 5));
    }
    #panToValues(scale, values) {
        values = values.filter(Number.isFinite).sort((a, b) => a - b);
        if (!values.length) {
            return false;
        }

        const [min, max] = scale.domain();
        const span = max - min;
        if (!Number.isFinite(span) || span <= 0) {
            return false;
        }

        const margin = span * 0.1;
        let bestMin = min;
        let bestCount = 0;
        let bestMargin = -1;
        let bestShift = Infinity;

        // Maximize coverage, then margin, then minimize movement.
        for (let left = 0, right = 0; left < values.length; left++) {
            while (right < values.length &&
                   values[right] - values[left] <= span) {
                right++;
            }

            const count = right - left;
            const first = values[left];
            const last = values[right - 1];
            const padding = Math.min(margin, (span - (last - first)) / 2);
            const lo = last - span + padding;
            const hi = first - padding;
            const candidate = Math.max(lo, Math.min(hi, min));
            const shift = Math.abs(candidate - min);

            if (count > bestCount ||
                (count === bestCount && padding > bestMargin) ||
                (count === bestCount && padding === bestMargin &&
                 shift < bestShift)) {
                bestMin = candidate;
                bestCount = count;
                bestMargin = padding;
                bestShift = shift;
            }
        }

        if (bestMin === min) {
            return false;
        }
        scale.domain([bestMin, bestMin + span]);
        return true;
    }
    #rebase() {
        this.#layout.baseX = this.#layout.x.copy();
        this.#layout.baseY = this.#layout.y.copy();
        this.#interaction.rebasing = true;
        this.#draw.overlay.call(this.#interaction.zoom.transform, this.#d3.zoomIdentity);
        this.#interaction.rebasing = false;
    }
    #resize() {
        const w = this.#draw.root.clientWidth, h = this.#draw.root.clientHeight;
        if (!w || !h) {
            return;
        }
        this.#layout.margin.top = Math.max(24, this.#draw.legend.node().offsetHeight + 8);
        this.#layout.w = Math.max(1, w - this.#layout.margin.left - this.#layout.margin.right);
        this.#layout.h = Math.max(1, h - this.#layout.margin.top - this.#layout.margin.bottom);
        const ratio = globalThis.devicePixelRatio || 1;
        this.#draw.canvas.width = Math.round(w * ratio);
        this.#draw.canvas.height = Math.round(h * ratio);
        this.#draw.ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        this.#draw.plot.attr('transform', `translate(${this.#layout.margin.left},${this.#layout.margin.top})`);
        this.#layout.x.range([0, this.#layout.w]);
        this.#layout.y.range([this.#layout.h, 0]);
        this.#draw.overlay.attr('width', this.#layout.w).attr('height', this.#layout.h);
        this.#interaction.zoom.extent([[0, 0], [this.#layout.w, this.#layout.h]]);
        this.#rebase();
        this.#schedule();
    }
    #schedule() {
        if (!this.#lifecycle.frame) {
            this.#lifecycle.frame = requestAnimationFrame(() => {
                this.#lifecycle.frame = 0;
                this.#render();
            });
        }
    }
    #decimate(data) {
        const out = [];
        let bucket = [], col = null;
        const flush = () => {
            if (!bucket.length) {
                return;
            }
            let lo = 0, hi = 0;
            for (let i = 1; i < bucket.length; i++) {
                if (bucket[i].y < bucket[lo].y) {
                    lo = i;
                }
                if (bucket[i].y > bucket[hi].y) {
                    hi = i;
                }
            }
            for (const i of [...new Set([0, lo, hi, bucket.length - 1])].sort((a, b) => a - b)) {
                out.push(bucket[i]);
            }
            bucket = [];
        };
        for (const p of data) {
            if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
                flush();
                out.push(p);
                col = null;
                continue;
            }
            const c = Math.floor(this.#layout.x(p.x));
            if (c !== col) {
                flush();
                col = c;
            }
            bucket.push(p);
        }
        flush();
        return out;
    }
    #render() {
        const { root, gx, gy, xlabel, ylabel, legend } = this.#draw;
        if (!this.#layout.w || !this.#layout.h) {
            return;
        }
        const d3 = this.#d3;
        const { x, y, w, h, margin } = this.#layout;
        const { ctx } = this.#draw;
        const visible = this.#datasets.filter(ds => !ds.hidden);
        const labels = legend.selectAll('span')
            .data(visible)
            .join(enter => {
                const label = enter.append('span')
                    .style('color', 'black')
                    .style('font-weight', 'bold');
                label.append('i')
                    .style('display', 'inline-block')
                    .style('width', '2em')
                    .style('height', '3px')
                    .style('vertical-align', 'middle')
                    .style('margin-right', '0.4em');
                label.append('b');
                return label;
            });
        labels.select('i').style('background-color', ds => ds.track.color());
        labels.select('b').text(ds => ds.track.name);
        const top = Math.max(24, legend.node().offsetHeight + 8);
        if (top !== margin.top) {
            this.#resize();
            return;
        }
        const axisX = d3.axisBottom(x)
            .ticks(Math.max(2, Math.min(8, Math.floor(w / 90))))
            .tickFormat(v => this.#xFormat(v))
            .tickSize(-h);
        if (this.#isTime) {
            const timeScale = d3.scaleUtc().domain(x.domain());
            const ticks = Math.max(2, Math.min(8, Math.floor(w / 90)));
            axisX.tickValues(timeScale.ticks(ticks).map(Number));
            axisX.tickFormat(() => '');
        }
        const axisY = d3.axisLeft(y)
            .ticks(Math.max(2, Math.floor(h / 42)))
            .tickFormat(v => this.#yFormat(v))
            .tickSize(-w);
        if (this.#category && !this.#isFreq) {
            const ticks = this.#category.map((_, i) => i);
            if (this.#isTime) {
                axisY.tickValues(ticks.filter(v => v >= y.domain()[0] && v <= y.domain()[1]));
            } else {
                axisX.tickValues(ticks.filter(v => v >= x.domain()[0] && v <= x.domain()[1]));
            }
        }
        gx.attr('transform', `translate(0,${h})`).call(axisX);
        if (this.#isTime) {
            const span = x.domain()[1] - x.domain()[0];
            const formatTime = d3.utcFormat(span < 10000 ? '%H:%M:%S.%L' : '%H:%M:%S');
            const formatDate = d3.utcFormat('%Y-%m-%d');
            const labels = gx.selectAll('.tick text').text(null);
            labels.append('tspan')
                .attr('x', 0)
                .text(v => formatTime(new Date(v)));
            labels.append('tspan')
                .attr('x', 0)
                .attr('dy', '1.2em')
                .text(v => formatDate(new Date(v)));
        }
        gy.call(axisY);
        for (const g of [gx, gy]) {
            g.selectAll('.tick line').attr('stroke-opacity', .18);
            g.selectAll('.tick text').attr('font-size', 10);
        }
        const name = (this.#field.name || this.#fieldSelect.value) + (this.#field.unit ? ` [${this.#field.unit}]` : '');
        xlabel.attr('x', w / 2)
            .attr('y', h + 38)
            .text(this.#isTime
                ? 'Time UTC'
                : this.#isFreq
                ? 'Frequency Hz'
                : name);
        ylabel.attr('transform', `translate(-60,${h / 2}) rotate(-90)`)
            .text(this.#isTime
                ? (this.#mode === 'Time series'
                ? name
                : `${this.#mode} ${name}`)
                : this.#isFreq
                ? (this.#mode === 'Fourier (dB)'
                ? 'Amplitude dB'
                : 'Amplitude')
                : this.#mode === 'CDF'
                ? 'Cumulative density'
                : 'Density');
        ctx.clearRect(0, 0, root.clientWidth, root.clientHeight);
        ctx.save();
        ctx.translate(margin.left, margin.top);
        ctx.beginPath();
        ctx.rect(0, 0, w, h);
        ctx.clip();
        const line = d3.line()
            .defined(p => Number.isFinite(p.x) && Number.isFinite(p.y))
            .x(p => x(p.x))
            .y(p => y(p.y))
            .context(ctx);
        this.#interaction.index = d3.quadtree().x(p => p.sx).y(p => p.sy);
        for (const ds of visible) {
            const points = ds.data.length > 4 * w ? this.#decimate(ds.data) : ds.data;
            ctx.beginPath();
            ctx.strokeStyle = ds.track.color();
            ctx.lineWidth = 2;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'bevel';
            line(points);
            ctx.stroke();
            // Index original visible points, not decimated samples.
            for (const p of ds.data) {
                if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
                    continue;
                }
                const sx = x(p.x), sy = y(p.y);
                if (sx >= 0 && sx <= w && sy >= 0 && sy <= h) {
                    this.#interaction.index.add({ point: p, ds, sx, sy });
                }
            }
        }
        ctx.restore();
        this.#interaction.hover = null;
        this.#drawAnnotations();
    }
    #inspect(event) {
        const [x, y] = this.#d3.pointer(event, this.#draw.plot.node());
        this.#interaction.hover = this.#interaction.index?.find(x, y) || null;
        this.#drawAnnotations();
    }
    #drawAnnotations() {
        const { root, annotations, dot, tooltip } = this.#draw;
        if (!this.#layout.w) {
            return;
        }
        const { x, y, w, h } = this.#layout;
        const { hover } = this.#interaction;
        const a = [];
        const add = (axis, value, color, label = '') => {
            if (Number.isFinite(value)) {
                a.push({ axis, value, color, label });
            }
        };
        if (this.#isTime) {
            add('x', this.#interaction.datetime, D3ChartView.COLOR_TIME);
        }
        if (this.#mode === 'CDF') {
            for (const q of [.5, .68, .95, .997]) {
                add('y', q, D3ChartView.COLOR_GRAY, String(q));
            }
        }
        if (hover && !this.#isFreq) {
            const s = hover.ds.stats, c = hover.ds.track.color(), axis = this.#isTime ? 'y' : 'x', fmt = v => this.#fieldFormat(v);
            const stat = (v, label) => {
                if (Number.isFinite(v)) {
                    add(axis, v, c, `${label} = ${fmt(v)}`);
                }
            };
            if (this.#mode === 'CDF') {
                stat(s.q50, 'x̃');
                stat(s.q68, 'Q68');
                stat(s.q95, 'Q95');
                stat(s.q99, 'Q99.7');
            } else {
                stat(s.min, 'min');
                stat(s.max, 'max');
                if (!this.#category) {
                    stat(s.mean, 'μ');
                    stat(s.mean + s.sigma, 'μ+σ');
                    stat(s.mean - s.sigma, 'μ-σ');
                }
            }
        }
        const visible = a.filter(p => {
            const v = p.axis === 'x' ? x(p.value) : y(p.value);
            return v >= 0 && v <= (p.axis === 'x' ? w : h);
        });
        const g = annotations.selectAll('g').data(visible).join(enter => {
            const g = enter.append('g');
            g.append('line');
            g.append('text');
            return g;
        });
        g.select('line')
            .attr('x1', p => p.axis === 'x' ? x(p.value) : 0)
            .attr('x2', p => p.axis === 'x' ? x(p.value) : w)
            .attr('y1', p => p.axis === 'y' ? y(p.value) : 0)
            .attr('y2', p => p.axis === 'y' ? y(p.value) : h)
            .attr('stroke', p => p.color)
            .attr('stroke-dasharray', '6 6');
        g.select('text')
            .attr('transform', p => p.axis === 'x' ? `translate(${x(p.value) - 3},${h - 4}) rotate(-90)` : `translate(4,${Math.max(10, y(p.value) - 3)})`)
            .attr('fill', p => p.color)
            .attr('font-size', 10)
            .attr('paint-order', 'stroke')
            .attr('stroke', 'white')
            .attr('stroke-width', 3)
            .text(p => p.label);
        if (!hover) {
            dot.attr('display', 'none');
            tooltip.style('display', 'none');
            return;
        }
        const p = hover.point, c = p.epoch?.color || hover.ds.track.color();
        dot.attr('display', null)
            .attr('cx', hover.sx)
            .attr('cy', hover.sy)
            .attr('stroke', c)
            .attr('fill', setAlpha(c, .8));
        const unit = this.#field.unit ? ` ${this.#field.unit}` : '';
        let text = hover.ds.track.name + '\n';
        if (this.#isTime) {
            text += `${this.#field.name}: ${this.#category ? this.#fieldFormat(p.y) : p.y}${unit}\nTime UTC: ${this.#xFormat(p.x)}`;
        } else if (this.#isFreq) {
            text += `Amplitude: ${this.#yFormat(p.y)}${this.#mode === 'Fourier (dB)' ? ' dB' : ''}\nFrequency: ${this.#xFormat(p.x)} Hz`;
        } else {
            text += `${this.#mode === 'CDF' ? 'Cumulative density' : 'Density'}: ${this.#yFormat(p.y)}\n${this.#field.name}: ${this.#category ? this.#fieldFormat(p.x) : p.x}${unit}`;
        }
        tooltip.text(text).style('display', 'block');
        const el = tooltip.node();
        tooltip.style('left', `${Math.max(0, Math.min(root.clientWidth - el.offsetWidth, this.#layout.margin.left + hover.sx + 10))}px`)
            .style('top', `${Math.max(0, Math.min(root.clientHeight - el.offsetHeight, this.#layout.margin.top + hover.sy + 10))}px`);
    }
    #startBox(e) {
        if (!e.shiftKey || e.button !== 0) {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
        const node = this.#draw.overlay.node(), id = e.pointerId;
        node.setPointerCapture(id);
        this.#interaction.hover = null;
        this.#drawAnnotations();
        const pos = ev => this.#d3.pointer(ev, this.#draw.plot.node())
            .map((v, i) => Math.max(0, Math.min(i ? this.#layout.h : this.#layout.w, v)));
        const start = pos(e);
        const rect = this.#draw.brushLayer.append('rect')
            .attr('fill', '#808080')
            .attr('fill-opacity', .15)
            .attr('stroke', '#808080')
            .attr('pointer-events', 'none');
        const move = ev => {
            const p = pos(ev);
            rect.attr('x', Math.min(start[0], p[0]))
                .attr('y', Math.min(start[1], p[1]))
                .attr('width', Math.abs(p[0] - start[0]))
                .attr('height', Math.abs(p[1] - start[1]));
        };
        const end = ev => {
            node.removeEventListener('pointermove', move);
            node.removeEventListener('pointerup', end);
            node.removeEventListener('pointercancel', end);
            rect.remove();
            if (node.hasPointerCapture(id)) {
                node.releasePointerCapture(id);
            }
            if (ev.type === 'pointercancel') {
                return;
            }
            const p = pos(ev);
            if (Math.abs(p[0] - start[0]) > 4 && Math.abs(p[1] - start[1]) > 4) {
                this.#layout.x.domain([
                    this.#layout.x.invert(Math.min(start[0], p[0])),
                    this.#layout.x.invert(Math.max(start[0], p[0]))
                ]);
                this.#layout.y.domain([
                    this.#layout.y.invert(Math.max(start[1], p[1])),
                    this.#layout.y.invert(Math.min(start[1], p[1]))
                ]);
                this.#interaction.fitted = false;
                this.#rebase();
                this.#schedule();
            }
        };
        node.addEventListener('pointermove', move);
        node.addEventListener('pointerup', end);
        node.addEventListener('pointercancel', end);
    }

    static FIELDS_HIDDEN       = ['time', 'date', 'itow'];
    static CHART_TIMESERIES    = 'Time series';
    static CHART_CUMULATIVE    = 'Cumulative';
    static CHART_DERIVATIVE    = 'Derivative';
    static CHART_CDF           = 'CDF';
    static CHART_HISTOGRAM     = 'Histogram';
    static CHART_HISTOGRAM_FD  = 'Histogram (FD)';
    static CHART_KDE           = 'Kernel density';
    static CHART_FFT           = 'Fourier';
    static CHART_FFT_DB        = 'Fourier (dB)';
    static CHARTS_TIME = ['Time series', 'Cumulative', 'Derivative'];
    static CHARTS_DIST = ['CDF', 'Kernel density', 'Histogram', 'Histogram (FD)'];
    static CHARTS_FREQ = ['Fourier', 'Fourier (dB)'];
    static LINE_WIDTH          = 2;
    static HOVER_RADIUS        = 5;
    static COLOR_TIME          = '#ff4c00';
    static COLOR_GRAY          = '#808080';

    #container
    #fieldSelect
    #modeSelect
    #d3
    #datasets
    #chartModeButtons

    #draw = {
        root: undefined,
        canvas: undefined,
        ctx: undefined,
        svg: undefined,
        plot: undefined,
        gx: undefined,
        gy: undefined,
        xlabel: undefined,
        ylabel: undefined,
        legend: undefined,
        annotations: undefined,
        overlay: undefined,
        brushLayer: undefined,
        dot: undefined,
        tooltip: undefined
    };

    #layout = {
        w: 0,
        h: 0,
        margin: undefined,
        x: undefined,
        y: undefined,
        baseX: undefined,
        baseY: undefined
    };

    #interaction = {
        zoom: undefined,
        fitted: true,
        rebasing: false,
        index: undefined,
        hover: undefined,
        datetime: undefined
    };

    #lifecycle = {
        frame: 0,
        abort: undefined,
        resizeObserver: undefined,
        originalCanvas: false,
        originalStyle: undefined
    };

}
// Existing imports can retain the ChartView class name.
export { D3ChartView as ChartView };
