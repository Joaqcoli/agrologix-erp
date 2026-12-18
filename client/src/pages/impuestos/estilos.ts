// CSS del módulo Impuestos — sacado de diseno-caja/impuestos-maqueta-v4.html (mismo lenguaje que Compras/Caja).
export const IMX_CSS = `
.imx{background:#f4f4f1;min-height:100%;padding:30px 24px 56px;font-family:'Inter',system-ui,sans-serif;color:#1e2420;-webkit-font-smoothing:antialiased;}
.imx *{box-sizing:border-box;}
.imx-wrap{max-width:1240px;margin:0 auto;display:flex;flex-direction:column;gap:22px;}
.imx-top{display:flex;align-items:flex-start;justify-content:space-between;gap:18px;flex-wrap:wrap;}
.imx-title{margin:0;font-family:'Bricolage Grotesque','Inter',sans-serif;font-size:27px;font-weight:700;letter-spacing:-.02em;}
.imx-sub{font-size:13.5px;color:#666b60;margin-top:5px;}
.imx-topright{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
.imx-select{appearance:none;-webkit-appearance:none;background:#fff url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23666b60' stroke-width='2.4'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E") no-repeat right 11px center;border:1px solid #ecece8;border-radius:10px;padding:9px 30px 9px 14px;font-family:inherit;font-size:13.5px;font-weight:500;color:#1e2420;min-width:118px;cursor:pointer;}
.imx-select-sm{min-width:84px;}
.imx-select:focus{outline:none;border-color:#5f8020;box-shadow:0 0 0 3px rgba(107,138,42,.14);}
.imx-arcabtn{display:flex;align-items:center;gap:8px;background:#fff;color:#1e2420;border:1px solid #ecece8;border-radius:10px;padding:9px 14px;font-size:13.5px;font-weight:500;cursor:pointer;font-family:inherit;}
.imx-arcabtn:hover{background:#f6f6f2;}
.imx-arcabtn.warn{border-color:#e8c97a;padding-right:12px;}
.imx-bang{width:18px;height:18px;border-radius:50%;background:#e0a526;color:#fff;font-size:12px;font-weight:800;display:flex;align-items:center;justify-content:center;margin-left:2px;}
.imx-green{color:#4f6d1f;}
.imx-neg{color:#b0553f;font-weight:600;}
.imx-pos{color:#4f6d1f;font-weight:600;}
.imx-dash{color:#a3a79e;}
.imx-link{color:#4f6d1f;font-size:13px;font-weight:600;text-decoration:none;}
.imx-link:hover{color:#3a5214;}
.imx-nav{display:flex;align-items:center;gap:14px;flex-wrap:wrap;}
.imx-navlink{margin-left:auto;}
.imx-seg{display:inline-flex;flex-wrap:wrap;background:#eeeeea;border-radius:10px;padding:3px;gap:2px;}
.imx-segbtn{font-size:13px;font-weight:600;padding:8px 16px;border-radius:8px;color:#565b51;}
.imx-segbtn.on{background:#5f8020;color:#fff;box-shadow:0 1px 2px rgba(0,0,0,.12);}
.imx-segbtn.off{color:#a3a79e;cursor:default;}
.imx-card{background:#fff;border:1px solid #ecece8;border-radius:16px;}
.imx-error{padding:16px 20px;color:#b0553f;font-size:14px;}
.imx-posiva{padding:24px 26px;display:flex;flex-direction:column;gap:18px;}
.imx-cardhead{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;}
.imx-h2{margin:0;font-family:'Bricolage Grotesque','Inter',sans-serif;font-size:17px;font-weight:700;letter-spacing:-.01em;}
.imx-p{margin:4px 0 0;font-size:13px;color:#666b60;line-height:1.45;}
.imx-chip{font-size:12px;font-weight:500;color:#565b51;background:#f1f2ee;border:1px solid #e6e7e1;padding:4px 11px;border-radius:20px;}
.imx-tiles{display:flex;flex-wrap:wrap;gap:12px;align-items:stretch;}
.imx-tile{flex:1 1 210px;min-width:0;padding:16px 18px;border-radius:14px;background:#f7f7f4;}
.imx-tile.sm{flex:1 1 200px;padding:14px 16px;border-radius:12px;}
.imx-tile.pay{background:#f8ede8;}
.imx-tile.pay .imx-lab,.imx-tile.pay .imx-big{color:#b0553f;}
.imx-tile.fav{background:#eef3e3;}
.imx-tile.fav .imx-lab,.imx-tile.fav .imx-big{color:#4f6d1f;}
.imx-lab{font-size:11.5px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:#666b60;}
.imx-big{font-family:'Bricolage Grotesque','Inter',sans-serif;font-size:28px;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums;margin-top:8px;line-height:1.1;}
.imx-bigger{font-size:34px;}
.imx-mid{font-family:'Bricolage Grotesque','Inter',sans-serif;font-size:26px;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums;margin-top:6px;}
.imx-note{font-size:12.5px;color:#666b60;margin-top:8px;font-variant-numeric:tabular-nums;}
.imx-tile.sm .imx-note{margin-top:4px;}
.imx-bar{display:flex;gap:2px;height:14px;border-radius:7px;overflow:hidden;background:#f1f2ee;}
.imx-legend{display:flex;flex-wrap:wrap;gap:8px 22px;margin-top:10px;}
.imx-legend span{display:flex;align-items:center;gap:7px;font-size:12.5px;color:#565b51;}
.imx-legend i{width:10px;height:10px;border-radius:3px;display:inline-block;}
.imx-row{display:flex;flex-wrap:wrap;gap:18px;align-items:stretch;}
.imx-fyt{flex:3 1 600px;min-width:0;padding:22px 6px 6px;display:flex;flex-direction:column;gap:16px;}
.imx-pad{padding:0 16px;}
.imx-ret{flex:2 1 300px;min-width:0;padding:20px 22px 16px;display:flex;flex-direction:column;}
.imx-ret .imx-lab{font-size:12px;letter-spacing:.06em;}
.imx-retrow{display:flex;justify-content:space-between;align-items:baseline;gap:12px;padding:10px 0;border-top:1px solid #f0f0ec;}
.imx-retrow .n{font-size:13.5px;font-weight:500;}
.imx-retrow .v{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums;}
.imx-retrow .imx-note{font-size:12px;}
.imx-scroll{overflow-x:auto;position:relative;}
.imx-t{border-collapse:separate;border-spacing:0;width:100%;min-width:500px;}
.imx-t thead th{font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#666b60;padding:0 16px 12px;border-bottom:1px solid #eeeeea;white-space:nowrap;text-align:left;width:23%;}
.imx-t thead th.r{text-align:right;}
.imx-t tbody th,.imx-t tbody td{padding:13px 16px;border-bottom:1px solid #f3f3ef;font-size:14px;}
.imx-t tbody th{text-align:left;font-weight:500;}
.imx-t tbody td{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;}
.imx-t tbody tr.b th,.imx-t tbody tr.b td{font-weight:600;}
.imx-t tbody tr:last-child th,.imx-t tbody tr:last-child td{border-bottom:0;}
.imx-t tbody tr:hover th,.imx-t tbody tr:hover td{background:#f8f8f5;}
.imx-t tfoot th,.imx-t tfoot td{padding:14px 16px;border-top:1px solid #e4e4de;font-size:14px;font-weight:700;background:#fafaf7;}
.imx-t tfoot th{text-align:left;}
.imx-t tfoot td{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;}
@media(max-width:640px){.imx{padding:20px 14px 40px;}.imx-posiva{padding:18px 16px;}.imx-navlink{margin-left:0;}}

/* Diálogo "Subir archivos de ARCA" */
.imd{font-family:'Inter',system-ui,sans-serif;color:#1e2420;display:flex;flex-direction:column;gap:18px;-webkit-font-smoothing:antialiased;}
.imd h1{margin:0;font-family:'Bricolage Grotesque','Inter',sans-serif;font-size:22px;font-weight:700;letter-spacing:-.02em;}
.imd-intro{margin:6px 0 0;font-size:13.5px;color:#666b60;line-height:1.5;}
.imd-files{display:flex;flex-wrap:wrap;gap:10px;}
.imd-file{flex:1 1 300px;display:flex;align-items:center;gap:10px;background:#fff;border:1px solid #ecece8;border-radius:12px;padding:12px 14px;cursor:pointer;text-align:left;font-family:inherit;color:inherit;}
.imd-file:hover{border-color:#d9d9d3;}
.imd-file .t{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.imd-file .s{font-size:12px;color:#666b60;}
.imd-file .s.err{color:#b0553f;}
.imd-sec{background:#fff;border:1px solid #ecece8;border-radius:16px;padding:18px 20px 4px;}
.imd-sec h2{margin:0;font-family:'Bricolage Grotesque','Inter',sans-serif;font-size:16px;font-weight:700;}
.imd-sec>p{margin:4px 0 8px;font-size:13px;color:#666b60;}
.imd-item{padding:16px 0;border-top:1px solid #ecece8;display:flex;flex-direction:column;gap:10px;}
.imd-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;}
.imd-ic{width:26px;height:26px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex:none;margin-top:1px;background:#faf1dc;color:#9a6a12;}
.imd-ic.ok{background:#eef3e3;color:#5f8020;}
.imd-name{font-size:14px;font-weight:600;}
.imd-meta{font-size:12.5px;color:#666b60;margin-top:2px;}
.imd-amt{text-align:right;font-variant-numeric:tabular-nums;font-size:13.5px;font-weight:600;}
.imd-amt div{font-size:12px;color:#5f8020;}
.imd-amt div.g{color:#666b60;}
.imd-in{padding-left:38px;display:flex;flex-wrap:wrap;gap:6px;align-items:center;}
.imd-in.g10{gap:10px;}
.imd-pill{border:1px solid #dcdcd6;background:#fff;color:#4f544a;border-radius:20px;padding:6px 12px;font-size:12.5px;font-weight:500;cursor:pointer;font-family:inherit;}
.imd-pill[aria-pressed="true"]{border:1.5px solid #5f8020;background:#eef3e3;color:#4f6d1f;font-weight:600;}
.imd-sel{appearance:none;-webkit-appearance:none;background:#fff;border:1.5px solid #dcdcd6;border-radius:9px;padding:7px 12px;font-family:inherit;font-size:13px;font-weight:600;color:#1e2420;min-width:210px;max-width:100%;}
.imd-sel.need{border-color:#d9b45c;}
.imd-txt{border:1px solid #dcdcd6;border-radius:9px;padding:7px 12px;font-family:inherit;font-size:13px;color:#1e2420;width:220px;max-width:100%;}
.imd-or{font-size:12.5px;color:#666b60;}
.imd-lnk{background:transparent;border:0;padding:0;font-size:13px;font-weight:600;color:#4f6d1f;cursor:pointer;font-family:inherit;}
.imd-eff{padding-left:38px;font-size:12.5px;color:#666b60;font-weight:500;}
.imd-eff.ok{color:#4f6d1f;}
.imd-warn{background:#fdf6e6;border:1px solid #f0dca8;border-radius:12px;padding:12px 14px;font-size:12.5px;color:#7a5a12;line-height:1.5;}
.imd-warn ul{margin:6px 0 0;padding-left:18px;}
.imd-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;}
.imd-foot .n{font-size:12.5px;color:#666b60;flex:1 1 280px;}
.imd-btn{background:#fff;border:1px solid #ecece8;color:#1e2420;border-radius:10px;padding:10px 18px;font-size:14px;font-weight:500;cursor:pointer;font-family:inherit;}
.imd-btn.pri{background:#5f8020;border-color:#5f8020;color:#fff;font-weight:600;padding:10px 20px;}
.imd-btn:disabled{opacity:.55;cursor:default;}
@media(max-width:640px){.imd-in,.imd-eff{padding-left:0;}}

/* Bloque B — Facturas recibidas */
.imx-segbtn{background:transparent;border:0;cursor:pointer;font-family:inherit;}
.imx-segbtn.off{cursor:default;}
.imx-topbtn{display:flex;align-items:center;gap:8px;background:#5f8020;color:#fff;border:1px solid #5f8020;border-radius:10px;padding:9px 14px;font-size:13.5px;font-weight:600;cursor:pointer;font-family:inherit;}
.imx-topbtn:hover{background:#557319;}
.imx-kpis{display:flex;flex-wrap:wrap;gap:16px;}
.imx-kpi{flex:1 1 240px;min-width:0;padding:16px 20px;}
.imx-kpi .imx-lab{font-size:12px;letter-spacing:.06em;}
.imx-kpi .imx-mid{margin-top:8px;}
.imx-kpi .imx-note{margin-top:4px;}
.imx-chips{display:flex;flex-wrap:wrap;gap:8px;}
.imx-chipa{font-size:13px;font-weight:600;text-decoration:none;padding:6px 13px;border-radius:20px;background:#fff;border:1px solid #ecece8;color:#3f443b;cursor:pointer;font-family:inherit;}
.imx-chipa:hover{background:#f6f6f2;}
.imx-dropwrap{padding:16px;}
.imx-drop{display:flex;align-items:center;gap:16px;flex-wrap:wrap;border:1.5px dashed #c4c9bb;border-radius:14px;padding:18px 20px;background:#fafaf7;transition:background .15s,border-color .15s;}
.imx-drop.over{background:#eef3e3;border-color:#5f8020;}
.imx-dropic{width:40px;height:40px;border-radius:11px;background:#eef3e3;color:#5f8020;display:flex;align-items:center;justify-content:center;flex:none;}
.imx-droptx{flex:1 1 320px;min-width:0;}
.imx-droptx .t{font-size:14.5px;font-weight:600;}
.imx-droptx .s{font-size:13px;color:#666b60;margin-top:3px;line-height:1.45;}
.imx-btns{display:flex;gap:8px;flex-wrap:wrap;}
.imx-btn{display:flex;align-items:center;gap:8px;background:#fff;color:#1e2420;border:1px solid #ecece8;border-radius:10px;padding:9px 14px;font-size:13.5px;font-weight:500;cursor:pointer;font-family:inherit;white-space:nowrap;}
.imx-btn:hover{background:#f6f6f2;}
.imx-btn:disabled{opacity:.55;cursor:default;}
.imx-btn svg{color:#5f8020;}
.imx-sec{padding:22px 6px 6px;display:flex;flex-direction:column;gap:16px;scroll-margin-top:16px;}
.imx-t.auto thead th{width:auto;}
.imx-t thead th.c,.imx-t tbody td.c{text-align:center;}
.imx-t tbody td.l{text-align:left;}
.imx-t tbody td.b{font-weight:600;}
.imx-t tfoot td.l{text-align:left;}
.imx-tname{font-weight:600;}
.imx-tsub{font-size:12px;color:#666b60;margin-top:2px;font-weight:400;white-space:normal;}
.imx-minibar{height:4px;border-radius:2px;background:#ecece8;margin-top:6px;overflow:hidden;min-width:60px;}
.imx-minibar div{height:4px;background:#5f8020;}
.imx-switch{width:36px;height:20px;border-radius:10px;border:0;background:#c9ccc3;position:relative;padding:0;vertical-align:middle;cursor:pointer;transition:background .15s;}
.imx-switch span{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .15s;}
.imx-switch[aria-checked="true"]{background:#5f8020;}
.imx-switch[aria-checked="true"] span{left:18px;}
.imx-switch:disabled{opacity:.6;cursor:default;}
.imx-cargar{background:#fff;border:1px solid #dcdcd6;border-radius:8px;padding:6px 10px;font-size:12.5px;font-weight:600;color:#4f6d1f;cursor:pointer;font-family:inherit;white-space:nowrap;}
.imx-cargar:hover{background:#f6f6f2;}
.imx-mini{background:transparent;border:0;padding:0;margin-top:3px;font-size:11.5px;font-weight:600;color:#4f6d1f;cursor:pointer;font-family:inherit;}
.imx-mini:hover{text-decoration:underline;}
.imx-namebtn{background:transparent;border:0;padding:0;font:inherit;color:inherit;cursor:pointer;text-align:left;}
.imx-namebtn:hover .imx-tname{text-decoration:underline;}
.imx-subhead{padding:6px 16px 0;font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#666b60;}
.imx-pdfno{font-size:11.5px;font-weight:600;padding:3px 9px;border-radius:6px;background:#f8ede8;color:#b0553f;border:0;cursor:pointer;font-family:inherit;white-space:nowrap;}
.imx-pdfok{font-size:11.5px;font-weight:600;padding:3px 9px;border-radius:6px;background:#eef3e3;color:#4f6d1f;text-decoration:none;white-space:nowrap;}
.imx-reclamar{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;background:#eef3e3;border-radius:12px;padding:14px 18px;}
.imx-reclamar .tx{font-size:14px;line-height:1.5;}
.imx-reclamar button{background:transparent;border:0;padding:0;font-size:13.5px;font-weight:600;color:#4f6d1f;cursor:pointer;white-space:nowrap;font-family:inherit;}
.imx-empty{padding:4px 16px 14px;font-size:13px;color:#666b60;}
.imx-info{margin:0 16px;background:#fdf6e6;border:1px solid #f0dca8;border-radius:12px;padding:10px 14px;font-size:12.5px;color:#7a5a12;line-height:1.5;}

/* Diálogos del Bloque B */
.imd-list{background:#fff;border:1px solid #ecece8;border-radius:16px;overflow:hidden;}
.imd-row{display:flex;align-items:center;gap:14px;flex-wrap:wrap;padding:14px 16px;border-top:1px solid #f0f0ec;}
.imd-list>.imd-row:first-child{border-top:0;}
.imd-doc{width:38px;height:46px;border-radius:6px;background:#f3f3ef;border:1px solid #e4e4de;color:#6f7469;display:flex;align-items:center;justify-content:center;flex:none;}
.imd-c1{flex:2 1 220px;min-width:0;}
.imd-c2{flex:2 1 200px;min-width:0;}
.imd-c3{flex:1 1 120px;min-width:0;text-align:right;font-variant-numeric:tabular-nums;}
.imd-c1 .n{font-size:14px;font-weight:600;}
.imd-c1 .s,.imd-c2 .s{font-size:12.5px;color:#666b60;margin-top:2px;}
.imd-c2 .t{font-size:13.5px;}
.imd-c2 .s{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.imd-c3 .t{font-size:14.5px;font-weight:600;}
.imd-c3 .s{font-size:12px;color:#5f8020;margin-top:2px;font-weight:600;}
.imd-badge{display:inline-block;font-size:11.5px;font-weight:600;padding:3px 10px;border-radius:20px;background:#eef3e3;color:#4f6d1f;white-space:nowrap;}
.imd-badge.warn{background:#faf1dc;color:#9a6a12;}
.imd-badge.err{background:#f8ede8;color:#b0553f;}
.imd-badge.gray{background:#f1f2ee;color:#565b51;}
.imd-sub{margin:0 16px 14px 68px;border:1px solid #ecece8;border-radius:12px;padding:12px 14px 8px;background:#fafaf7;display:flex;flex-direction:column;gap:8px;}
.imd-subh{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
.imd-subh .q{font-size:13px;font-weight:600;color:#1e2420;margin-right:4px;}
.imd-oc{width:100%;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums;}
.imd-oc th,.imd-oc td{padding:7px 8px;}
.imd-oc thead th{font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#666b60;text-align:left;border-bottom:1px solid #ecece8;}
.imd-oc thead th.r,.imd-oc td.r{text-align:right;}
.imd-oc tbody th{text-align:left;font-weight:600;}
.imd-oc td.g{color:#666b60;}
.imd-oc tbody tr{border-bottom:1px solid #f3f3ef;}
.imd-oc tbody tr:last-child{border-bottom:0;}
.imd-eleg{font-size:12.5px;font-weight:600;padding:4px 8px;color:#4f6d1f;}
.imd-eleg.warn{color:#9a6a12;}
.imd-fix{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px 10px;}
.imd-fix label{display:flex;flex-direction:column;gap:3px;font-size:11.5px;font-weight:600;color:#666b60;}
.imd-fix input,.imd-fix select{border:1px solid #dcdcd6;border-radius:8px;padding:6px 9px;font-family:inherit;font-size:13px;color:#1e2420;background:#fff;font-variant-numeric:tabular-nums;min-width:0;}
.imd-msg{font-size:12.5px;color:#7a5a12;}
.imd-msg.err{color:#b0553f;}
.imd-num{border:1px solid #dcdcd6;border-radius:8px;padding:6px 9px;font-family:inherit;font-size:13.5px;text-align:right;width:150px;max-width:100%;font-variant-numeric:tabular-nums;}
.imd-mini{background:transparent;border:0;padding:0;font-size:12.5px;font-weight:600;color:#4f6d1f;cursor:pointer;font-family:inherit;}
.imd-mini.red{color:#b0553f;}
.imd-mini:disabled{opacity:.5;cursor:default;}
.imd-scan{position:relative;touch-action:none;user-select:none;max-width:100%;margin:0 auto;}
.imd-scan img,.imd-scan canvas{display:block;max-width:100%;height:auto;border-radius:8px;}
.imd-scan svg{position:absolute;inset:0;width:100%;height:100%;}
.imd-handle{position:absolute;width:30px;height:30px;margin:-15px 0 0 -15px;border-radius:50%;background:rgba(95,128,32,.25);border:2px solid #5f8020;touch-action:none;cursor:grab;}
@media(max-width:640px){.imd-sub{margin-left:16px;}}
/* Bloque C: Retenciones */
.imx-retmes{padding:20px 22px;display:flex;flex-wrap:wrap;gap:18px;align-items:center;}
.imx-retmes-tot{flex:1 1 220px;min-width:0;}
.imx-retmes-imp{flex:1 1 150px;min-width:0;padding:4px 0 4px 18px;border-left:1px solid #ecece8;}
.imx-retmes-imp .v{font-family:'Bricolage Grotesque','Inter',sans-serif;font-size:20px;font-weight:700;font-variant-numeric:tabular-nums;margin-top:8px;}
.imx-imp{display:inline-block;font-size:11.5px;font-weight:600;padding:2px 9px;border-radius:20px;white-space:nowrap;}
.imx-pdfgray{font-size:11.5px;font-weight:600;padding:3px 9px;border-radius:6px;background:#f1f2ee;color:#3f443b;text-decoration:none;white-space:nowrap;}
@media(max-width:640px){.imx-retmes-imp{flex:1 1 40%;padding-left:12px;}}
`;
