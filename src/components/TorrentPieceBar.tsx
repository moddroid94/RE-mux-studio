import React from 'react';

interface TorrentPieceBarProps {
  pieceMap: number[];
  headProgress: number;
  tailProgress: number;
  headBytes: number;
  tailBytes: number;
  totalPieces: number;
  compact?: boolean;
  showLegend?: boolean;
}

const formatMb = (bytes: number): string => {
  if (!bytes || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${mb.toFixed(0)} MB` : `${mb.toFixed(1)} MB`;
};

const getBucketClass = (state: number): string => {
  switch (state) {
    case 3:
      return 'bg-cyan-400'; // Head downloaded (ready)
    case 4:
      return 'bg-purple-400'; // Tail downloaded (ready)
    case 2:
      return 'bg-emerald-500'; // Body downloaded
    case 1:
      return 'bg-amber-400/80'; // Partial bucket
    case 5:
      return 'bg-cyan-500/35 animate-pulse'; // Head priority pending
    case 6:
      return 'bg-purple-500/35 animate-pulse'; // Tail priority pending
    default:
      return 'bg-slate-800/90'; // Missing
  }
};

export const TorrentPieceBar: React.FC<TorrentPieceBarProps> = ({
  pieceMap,
  headProgress,
  tailProgress,
  headBytes,
  tailBytes,
  totalPieces,
  compact = false,
  showLegend = true,
}) => {
  const safeMap = pieceMap && pieceMap.length > 0 ? pieceMap : [0];

  return (
    <div className="space-y-1.5">
      <div
        className={`w-full flex gap-[1px] rounded-md overflow-hidden bg-slate-950 border border-slate-800/90 p-[1px] ${
          compact ? 'h-2.5' : 'h-4'
        }`}
        title={`Piece map (${totalPieces} total) · First part ${headProgress.toFixed(0)}% · Last part ${tailProgress.toFixed(0)}%`}
      >
        {safeMap.map((state, idx) => (
          <div
            key={idx}
            className={`flex-1 h-full transition-colors duration-300 ${getBucketClass(state)}`}
          />
        ))}
      </div>

      {showLegend && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-400">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-sm bg-cyan-400 inline-block" />
              First part ({formatMb(headBytes)}):{' '}
              <strong className={headProgress >= 100 ? 'text-cyan-300' : 'text-slate-200'}>
                {headProgress.toFixed(0)}%
              </strong>
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-sm bg-purple-400 inline-block" />
              Last part ({formatMb(tailBytes)}):{' '}
              <strong className={tailProgress >= 100 ? 'text-purple-300' : 'text-slate-200'}>
                {tailProgress.toFixed(0)}%
              </strong>
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-sm bg-emerald-500 inline-block" />
              Body
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-sm bg-amber-400 inline-block" />
              Partial
            </span>
          </div>
          <span className="text-slate-500">{totalPieces} pieces</span>
        </div>
      )}
    </div>
  );
};
