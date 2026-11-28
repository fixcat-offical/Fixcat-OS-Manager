import React, { useState } from 'react';
import {
  X,
  ExternalLink,
  Maximize2,
  Minimize2,
  Check,
  Copy,
} from 'lucide-react';
import { ContainerItem } from '../types';
import { copyText } from '../lib/clipboard';
import { getOSIcon } from './icons/OSIcons';

interface NoVncModalProps {
  container: ContainerItem | null;
  onClose: () => void;
}

export const NoVncModal: React.FC<NoVncModalProps> = ({ container, onClose }) => {
  if (!container) return null;

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const vncUrl = container.osInfo.vncUrl || `http://localhost:${container.osInfo.noVncPort || 6080}/`;

  const handleCopyUrl = async () => {
    await copyText(vncUrl);
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 2000);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4">
      <div
        className={`bg-slate-900 border border-slate-800 rounded-2xl flex flex-col shadow-2xl overflow-hidden transition-all duration-300 ${
          isFullscreen ? 'w-full h-full fixed inset-0 rounded-none border-0' : 'w-full max-w-6xl h-[88vh]'
        }`}
      >
        {/* Top Control Bar */}
        <div className="bg-slate-950 px-4 py-2.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          {/* OS info */}
          <div className="flex items-center space-x-3">
            <div className="w-8 h-8 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-center">
              {getOSIcon(container.osInfo.type, 'w-5 h-5')}
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h3 className="font-bold text-white text-xs sm:text-sm">{container.osInfo.displayName}</h3>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-semibold">
                  Порт :{container.osInfo.noVncPort}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 font-mono">
                {container.Names[0]} • {container.osInfo.resolution || '1920x1080'}
              </p>
            </div>
          </div>

          {/* noVNC actions */}
          <div className="flex items-center space-x-2">
            {/* Copy Link */}
            <button
              onClick={handleCopyUrl}
              title="Скопировать прямую ссылку noVNC"
              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors cursor-pointer"
            >
              {copiedUrl ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
            </button>

            {/* Open in new browser tab */}
            <a
              href={vncUrl}
              target="_blank"
              rel="noreferrer"
              title="Открыть в новой вкладке браузера"
              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors cursor-pointer"
            >
              <ExternalLink className="w-4 h-4" />
            </a>

            {/* Fullscreen */}
            <button
              onClick={() => setIsFullscreen(!isFullscreen)}
              title={isFullscreen ? 'Свернуть' : 'На весь экран'}
              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors cursor-pointer"
            >
              {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>

            {/* Close */}
            <button
              onClick={onClose}
              title="Закрыть"
              className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-900/60 text-slate-300 hover:text-rose-200 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Remote Desktop Stage */}
        <div className="relative flex-1 bg-black flex items-center justify-center overflow-hidden">
          <iframe
            src={vncUrl}
            title={container.osInfo.displayName}
            className="w-full h-full border-0 bg-slate-950"
            allow="clipboard-read; clipboard-write; fullscreen"
          />
        </div>
      </div>
    </div>
  );
};
