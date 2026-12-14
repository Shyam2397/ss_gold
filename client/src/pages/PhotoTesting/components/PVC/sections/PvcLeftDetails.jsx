import { PVC_H, PVC_LEFT } from '../pvcLayout';
import { formatDate, formatWeight } from '../pvcFormat';

// LEFT area: the data rows (T.No / Date / Name / Product / Weight / GOLD / Karat / Remark)
export default function PvcLeftDetails({ formData, scale }) {
  const fd = formData || {};
  const L = PVC_LEFT;
  const fsz = (n) => `${Math.max(6, n * scale)}px`;
  const rowH = ((PVC_H * L.rowHeightPct) / 100) * scale;
  const labelW = ((L.colonX - L.left) / L.width) * 100;
  const colonW = ((L.valueX - L.colonX) / L.width) * 100;

  const rows = [
    { label: 'T.No', value: fd.tokenNo || fd.token_no || 'N/A', size: L.sizes.default, color: L.colors.value },
    { label: 'Date', value: formatDate(fd.date), size: L.sizes.default, color: L.colors.value },
    { label: 'Name', value: fd.name || 'N/A', size: L.sizes.default, color: L.colors.value },
    { label: 'Product', value: fd.sample || fd.product || 'N/A', size: L.sizes.default, color: L.colors.value },
    { label: 'Weight', value: formatWeight(fd.weight), size: L.sizes.default, color: L.colors.value },
    { label: 'GOLD', value: fd.goldFineness || fd.gold_fineness || '0.00', size: L.sizes.gold, color: L.colors.gold },
    { label: 'Karat', value: fd.karat || '0.00', size: L.sizes.karat, color: L.colors.karat },
    { label: 'Remark', value: fd.remarks || fd.remark || '-', size: L.sizes.remark, color: L.colors.remark },
  ];

  return (
    <div className="absolute" style={{ left: `${L.left}%`, top: `${L.top}%`, width: `${L.width}%` }}>
      {rows.map((r) => {
        const isGold = r.label === 'GOLD';
        const isRed = r.label === 'Karat' || r.label === 'Remark';
        const labelColor = isGold ? L.colors.gold : isRed ? r.color : L.colors.label;
        const labelSize = isGold ? L.sizes.gold : L.sizes.default;
        const weight = isGold ? L.weights.gold : L.weights.default;
        return (
          <div key={r.label} className="flex items-start" style={{ height: `${rowH}px`, lineHeight: 1, fontWeight: weight }}>
            <span style={{ width: `${labelW}%`, flexShrink: 0, color: labelColor, fontSize: fsz(labelSize) }}>{r.label}</span>
            <span style={{ width: `${colonW}%`, flexShrink: 0, color: labelColor, fontSize: fsz(labelSize) }}>:</span>
            <span
              title={String(r.value)}
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                color: r.color,
                fontSize: fsz(r.size),
                whiteSpace: 'nowrap',
              }}
            >
              {r.value}
            </span>
          </div>
        );
      })}
    </div>
  );
}
