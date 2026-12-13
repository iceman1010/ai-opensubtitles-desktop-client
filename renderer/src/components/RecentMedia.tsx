import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { AppConfig } from '../../../shared/appConfig';
import { useAPI } from '../contexts/APIContext';
import { UncontrolledTreeEnvironment, StaticTreeDataProvider, Tree, TreeItem, TreeItemIndex } from 'react-complex-tree';
import 'react-complex-tree/lib/style-modern.css';
import { logger } from '../utils/errorLogger';
import { track } from '../utils/analytics';
import SubtitlePreviewModal from './SubtitlePreviewModal';

interface RecentMediaItem {
  id: number;
  time: number;
  time_str: string;
  files?: string[];
}

interface RecentMediaProps {
  setAppProcessing: (processing: boolean, task?: string) => void;
  isVisible?: boolean;
  config?: AppConfig | null;
  onConfigUpdate?: (newConfig: Partial<AppConfig>) => Promise<void>;
}

interface TreeData {
  [key: string]: TreeItem<any>;
}

function RecentMedia({ setAppProcessing, isVisible = true, config, onConfigUpdate }: RecentMediaProps) {
  const { getRecentMedia, isAuthenticated, downloadFileByMediaId } = useAPI();

  const [recentMedia, setRecentMedia] = useState<RecentMediaItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [_focusedItem, _setFocusedItem] = useState<TreeItemIndex>();
  const [_expandedItems, _setExpandedItems] = useState<TreeItemIndex[]>([]);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [hasMorePages, setHasMorePages] = useState(true);
  const loadingRef = useRef(false);
  const treeContainerRef = useRef<HTMLDivElement>(null);
  const scrollToEndRef = useRef(false);
  const PAGE_SIZE = 20;

  // Race condition protection for downloads
  const isMountedRef = useRef(true);
  const downloadingFilesRef = useRef<Set<string>>(new Set());
  const [downloadingFiles, setDownloadingFiles] = useState<Set<string>>(new Set());

  // Preview state
  const [previewContent, setPreviewContent] = useState<string | null>(null);
  const [previewFileName, setPreviewFileName] = useState<string>('');
  const [previewLoadingKey, setPreviewLoadingKey] = useState<string | null>(null);

  const handlePreviewClose = useCallback(() => {
    setPreviewContent(null);
    setPreviewFileName('');
  }, []);

  // Get info panel visibility from config (default to true if not set)
  const showInfoPanel = !config?.hideRecentMediaInfoPanel;

  const loadRecentMedia = useCallback(async (page: number = 1, append: boolean = false) => {
    // Prevent multiple simultaneous calls using ref
    if (loadingRef.current) {
      return;
    }

    if (!isAuthenticated) {
      return;
    }

    loadingRef.current = true;
    if (append) {
      setIsLoadingMore(true);
    } else {
      setIsLoading(true);
      setAppProcessing(true, 'Loading recent media...');
    }

    try {
      const result = await getRecentMedia(page);

      if (result.success && result.data) {
        if (append) {
          setRecentMedia(prev => [...prev, ...result.data!]);
          scrollToEndRef.current = true;
        } else {
          setRecentMedia(result.data);
        }
        setCurrentPage(page);
        setHasMorePages(result.data.length >= PAGE_SIZE);
        setHasLoadedOnce(true);
        setAppProcessing(false);
      } else {
        throw new Error(result.error || 'Failed to load recent media');
      }
    } catch (error: any) {
      logger.error('RECENT_MEDIA', 'Error loading recent media', error);
      setAppProcessing(true, `Failed to load recent media: ${error.message || 'Unknown error'}`);
      setTimeout(() => setAppProcessing(false), 3000);
    } finally {
      loadingRef.current = false;
      setIsLoading(false);
      setIsLoadingMore(false);
    }
  }, [getRecentMedia, isAuthenticated, setAppProcessing]);

  // When appended items arrive, the tree remounts (key change) and fetches its items
  // asynchronously — scroll to the end of the list once the new content has rendered
  useEffect(() => {
    if (!scrollToEndRef.current || !treeContainerRef.current) return;
    scrollToEndRef.current = false;
    const el = treeContainerRef.current;
    const scrollToBottom = () => { el.scrollTop = el.scrollHeight; };
    requestAnimationFrame(() => requestAnimationFrame(scrollToBottom));
    const fallbackTimer = setTimeout(scrollToBottom, 150);
    return () => clearTimeout(fallbackTimer);
  }, [recentMedia.length]);

  useEffect(() => {
    if (isAuthenticated && isVisible && !hasLoadedOnce) {
      loadRecentMedia();
    }
  }, [isAuthenticated, isVisible, hasLoadedOnce, loadRecentMedia]);

  // Cleanup on unmount to prevent race conditions
  useEffect(() => {
    // Set mounted to true when component mounts
    isMountedRef.current = true;

    return () => {
      // Only set to false on actual unmount
      isMountedRef.current = false;
      downloadingFilesRef.current.clear();
    };
  }, []);

  // Defensive download function with race condition protection
  const handleDownload = useCallback(async (mediaId: number, fileName: string) => {
    // Create unique key for this download
    const fileKey = `${mediaId}-${fileName}`;

    // Prevent duplicate downloads (race condition #1)
    if (downloadingFilesRef.current.has(fileKey)) {
      logger.warn('RECENT_MEDIA', `Download already in progress for: ${fileName}`);
      return;
    }

    // Mark file as downloading (both ref and state for UI updates)
    downloadingFilesRef.current.add(fileKey);
    setDownloadingFiles(prev => new Set([...prev, fileKey]));

    try {
      setAppProcessing(true, `Downloading ${fileName}...`);

      const result = await downloadFileByMediaId(mediaId.toString(), fileName);

      if (result.success && result.content) {
        // Save file using Electron API (opens save dialog)
        const savedPath = await window.electronAPI.saveFile(result.content, fileName);
        if (savedPath) {
          logger.info('RECENT_MEDIA', `File downloaded successfully: ${savedPath}`);
          track('result_downloaded', { source: 'dashboard' });
          // Success message following app pattern
          setAppProcessing(true, `Downloaded ${fileName} successfully!`);
          setTimeout(() => {
            setAppProcessing(false);
          }, 2000);
        } else {
          throw new Error('File save was cancelled');
        }
      } else {
        throw new Error(result.error || 'Download failed');
      }
    } catch (error: any) {
      logger.error('RECENT_MEDIA', 'Download error', error);
      // Error message following app pattern
      setAppProcessing(true, `Download failed: ${error.message}`);
      setTimeout(() => {
        setAppProcessing(false);
      }, 3000);
    } finally {
      // Always cleanup
      downloadingFilesRef.current.delete(fileKey);
      setDownloadingFiles(prev => {
        const newSet = new Set(prev);
        newSet.delete(fileKey);
        return newSet;
      });
    }
  }, [downloadFileByMediaId, setAppProcessing]);

  const handlePreview = useCallback(async (mediaId: number, fileName: string) => {
    const fileKey = `${mediaId}-${fileName}`;
    if (previewLoadingKey) return;

    setPreviewLoadingKey(fileKey);
    try {
      setAppProcessing(true, `Loading preview for ${fileName}...`);
      const result = await downloadFileByMediaId(mediaId.toString(), fileName);

      if (result.success && result.content) {
        setPreviewContent(result.content);
        setPreviewFileName(fileName);
      } else {
        logger.error('RECENT_MEDIA', 'Preview failed:', result.error);
        setAppProcessing(true, `Preview failed: ${result.error || 'Unknown error'}`);
        setTimeout(() => setAppProcessing(false), 3000);
      }
    } catch (error: any) {
      logger.error('RECENT_MEDIA', 'Preview error', error);
      setAppProcessing(true, `Preview failed: ${error.message}`);
      setTimeout(() => setAppProcessing(false), 3000);
    } finally {
      setPreviewLoadingKey(null);
      setAppProcessing(false);
    }
  }, [downloadFileByMediaId, setAppProcessing, previewLoadingKey]);

  const handlePreviewDownload = useCallback(async () => {
    if (previewContent && previewFileName) {
      const savedPath = await window.electronAPI?.saveFile(previewContent, previewFileName);
      if (savedPath) {
        track('result_downloaded', { source: 'dashboard_preview' });
      }
    }
  }, [previewContent, previewFileName]);

  const formatDateTime = (timeStr: string) => {
    try {
      const date = new Date(timeStr.replace(' GMT', 'Z'));
      return date.toLocaleString();
    } catch {
      return timeStr;
    }
  };

  const getFileIcon = (fileName: string) => {
    const ext = fileName.toLowerCase().split('.').pop();
    switch (ext) {
      case 'srt':
      case 'vtt':
      case 'ass':
      case 'ssa':
        return 'fa-file-alt';
      case 'mp4':
      case 'avi':
      case 'mkv':
      case 'mov':
        return 'fa-file-video';
      case 'mp3':
      case 'wav':
      case 'flac':
        return 'fa-file-audio';
      default:
        return 'fa-file';
    }
  };

  // Convert RecentMediaItem[] to react-complex-tree data structure
  const treeData = useMemo<TreeData>(() => {
    const data: TreeData = {
      root: {
        index: 'root',
        isFolder: true,
        children: recentMedia.map(item => `media-${item.id}`),
        data: 'Recent Media'
      }
    };

    recentMedia.forEach(item => {
      // Media folder
      data[`media-${item.id}`] = {
        index: `media-${item.id}`,
        isFolder: true,
        children: item.files ? item.files.map((_, fileIndex) => `file-${item.id}-${fileIndex}`) : [],
        data: {
          type: 'media',
          id: item.id,
          title: `ID: ${item.id}`,
          subtitle: formatDateTime(item.time_str),
          filesCount: item.files ? item.files.length : 0
        }
      };

      // File items
      if (item.files) {
        item.files.forEach((file, fileIndex) => {
          data[`file-${item.id}-${fileIndex}`] = {
            index: `file-${item.id}-${fileIndex}`,
            isFolder: false,
            children: [],
            data: {
              type: 'file',
              fileName: file,
              icon: getFileIcon(file),
              mediaId: item.id
            }
          };
        });
      }
    });

    return data;
  }, [recentMedia]);

  // UncontrolledTreeEnvironment caches fetched items internally and StaticTreeDataProvider
  // emits no change events, so appending to recentMedia would never refresh the root's
  // children. Remount the environment (key) whenever the fetched list changes.
  const treeKey = recentMedia.length > 0
    ? `recent-media-${recentMedia.length}-${recentMedia[recentMedia.length - 1].id}`
    : 'recent-media-empty';
  const treeDataProvider = useMemo(() => new StaticTreeDataProvider(treeData), [treeData]);

  if (!isAuthenticated) {
    return (
      <div className="recent-media-screen" style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: '20px' }}>
        <h1>Recent Media</h1>
        <div style={{
          textAlign: 'center',
          padding: '40px',
          color: 'var(--text-secondary)'
        }}>
          <i className="fas fa-user-lock" style={{ fontSize: '48px', marginBottom: '20px', display: 'block' }}></i>
          <p>Please log in to view your recent media</p>
        </div>
      </div>
    );
  }

  const handleRefresh = () => {
    setHasLoadedOnce(false);
    setRecentMedia([]);
    setCurrentPage(1);
    setHasMorePages(true);
    loadRecentMedia(1, false);
  };

  const handleLoadMore = () => {
    loadRecentMedia(currentPage + 1, true);
  };

  return (
    <div className="recent-media-screen" style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: '20px', position: 'relative' }}>
      <h1 style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
        Recent Media
        {isAuthenticated && (
          <button
            onClick={handleRefresh}
            disabled={isLoading}
            title="Refresh"
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--text-secondary)',
              cursor: isLoading ? 'not-allowed' : 'pointer',
              padding: '4px',
              fontSize: '14px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: '4px',
              transition: 'color 0.2s ease'
            }}
            onMouseEnter={(e) => {
              if (!isLoading) {
                e.currentTarget.style.color = 'var(--text-primary)';
              }
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.color = 'var(--text-secondary)';
            }}
          >
            <i className={`fas fa-sync-alt${isLoading ? ' fa-spin' : ''}`}></i>
          </button>
        )}
      </h1>

      {isLoading && recentMedia.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '40px', color: 'var(--text-secondary)' }}>
          <i className="fas fa-spinner fa-spin" style={{ fontSize: '24px', marginBottom: '20px', display: 'block' }}></i>
          <p>Loading recent media...</p>
        </div>
      ) : recentMedia.length === 0 ? (
        <div style={{
          textAlign: 'center',
          padding: '40px',
          color: 'var(--text-secondary)'
        }}>
          <i className="fas fa-folder-open" style={{ fontSize: '48px', marginBottom: '20px', display: 'block' }}></i>
          <p>No recent media found</p>
          <small>Your transcriptions and translations will appear here</small>
        </div>
      ) : (
        <div
          ref={treeContainerRef}
          style={{
            flex: showInfoPanel ? 1 : '1 1 calc(100% - 120px)', // Expand more when info panel is hidden
            overflowY: 'auto',
          background: 'var(--bg-secondary)',
          borderRadius: '8px',
          border: '1px solid var(--border-color)',
          padding: '8px',
          minHeight: showInfoPanel ? 'auto' : 'calc(100vh - 180px)' // Take more height when info panel is hidden
        }}>
          <style>{`
            /* Reset react-complex-tree default styling */
            .rct-tree {
              background: transparent !important;
              border: none !important;
              font-family: inherit !important;
            }

            /* Remove ugly borders and outlines */
            .rct-tree-item {
              border: none !important;
              outline: none !important;
              box-shadow: none !important;
              background: transparent !important;
              padding: 4px 0 !important;
              margin: 0 !important;
              border-radius: 0 !important;
            }

            /* Remove focus borders */
            .rct-tree-item[data-rct-item-focused="true"] {
              outline: none !important;
              box-shadow: none !important;
              border: none !important;
              background: var(--bg-primary) !important;
              border-radius: 4px !important;
            }

            /* Clean hover states */
            .rct-tree-item:hover {
              background: var(--bg-primary) !important;
              border-radius: 4px !important;
              border: none !important;
              outline: none !important;
            }

            /* Fix tree item container */
            .rct-tree-item-li {
              list-style: none !important;
              margin: 0 !important;
              padding: 0 !important;
            }

            /* Clean up tree item title container */
            .rct-tree-item-title-container {
              padding: 4px 8px !important;
              margin: 0 !important;
              background: transparent !important;
              border: none !important;
              outline: none !important;
            }

            /* Remove default button styling */
            .rct-tree-item-button {
              background: transparent !important;
              border: none !important;
              outline: none !important;
              padding: 0 !important;
              margin: 0 !important;
              width: 100% !important;
              text-align: left !important;
              cursor: pointer !important;
            }

            /* Clean arrow styling */
            .rct-tree-item-arrow {
              background: transparent !important;
              border: none !important;
              outline: none !important;
              margin-right: 8px !important;
              padding: 0 !important;
              display: inline-flex !important;
              align-items: center !important;
              justify-content: center !important;
              width: 16px !important;
              height: 16px !important;
            }

            /* Tree structure lines */
            .rct-tree-item-li::before {
              display: none !important;
            }

            /* Indentation for child items */
            .rct-tree-item[data-rct-tree-item-depth="1"] {
              padding-left: 20px !important;
            }
            .rct-tree-item[data-rct-tree-item-depth="2"] {
              padding-left: 40px !important;
            }

            /* Clean selected state */
            .rct-tree-item[data-rct-item-selected="true"] {
              background: var(--primary-color) !important;
              color: white !important;
              border-radius: 4px !important;
            }

            /* Remove any drag and drop visual artifacts */
            .rct-tree-item-drag-over-top,
            .rct-tree-item-drag-over-bottom {
              display: none !important;
            }

            /* Improved hover and focus states for better UX */
            .rct-tree-item:hover .rct-tree-item-title-container {
              background: var(--bg-primary) !important;
              border-radius: 6px !important;
            }

            .rct-tree-item[data-rct-item-focused="true"] .rct-tree-item-title-container {
              background: var(--bg-primary) !important;
              border-radius: 6px !important;
            }

            /* Clean up any unwanted margins/padding */
            .rct-tree-container {
              padding: 0 !important;
              margin: 0 !important;
            }

            .rct-tree-items {
              list-style: none !important;
              padding: 0 !important;
              margin: 0 !important;
            }

            /* Smooth transitions for better interaction feel */
            .rct-tree-item-title-container {
              transition: background-color 0.15s ease, border-radius 0.15s ease !important;
            }

            /* Ensure proper spacing between tree levels */
            .rct-tree-item[data-rct-tree-item-depth="0"] {
              margin-bottom: 2px !important;
            }

            /* Fix any potential text selection issues */
            .rct-tree-item-title-container {
              user-select: none !important;
            }
          `}</style>
          <UncontrolledTreeEnvironment
            key={treeKey}
            dataProvider={treeDataProvider}
            getItemTitle={(item) => {
              if (item.data?.type === 'media') {
                return item.data.title;
              } else if (item.data?.type === 'file') {
                return item.data.fileName;
              }
              return item.data || 'Unknown';
            }}
            viewState={{}}
            renderItemTitle={({ item }) => {
              if (item.data?.type === 'media') {
                return (
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    padding: '6px 8px',
                    minHeight: '44px'
                  }}>
                    <i
                      className="fas fa-folder"
                      style={{
                        color: '#ffc107',
                        fontSize: '18px',
                        minWidth: '18px',
                        textAlign: 'center'
                      }}
                    ></i>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{
                        fontWeight: '600',
                        color: 'var(--text-primary)',
                        fontSize: '14px',
                        lineHeight: '1.2',
                        marginBottom: '2px'
                      }}>
                        {item.data.title}
                      </div>
                      <div style={{
                        fontSize: '11px',
                        color: 'var(--text-secondary)',
                        lineHeight: '1.2'
                      }}>
                        {item.data.subtitle}
                      </div>
                    </div>
                    {item.data.filesCount > 0 && (
                      <div style={{
                        fontSize: '11px',
                        color: 'var(--text-secondary)',
                        background: 'var(--bg-tertiary)',
                        padding: '3px 8px',
                        borderRadius: '12px',
                        border: '1px solid var(--border-color)',
                        whiteSpace: 'nowrap',
                        fontWeight: '500'
                      }}>
                        {item.data.filesCount} file{item.data.filesCount !== 1 ? 's' : ''}
                      </div>
                    )}
                  </div>
                );
              } else if (item.data?.type === 'file') {
                const fileKey = `${item.data.mediaId}-${item.data.fileName}`;
                const isDownloading = downloadingFiles.has(fileKey);

                return (
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    padding: '4px 8px',
                    minHeight: '32px',
                    width: '100%'
                  }}>
                    <i
                      className={`fas ${item.data.icon}`}
                      style={{
                        color: '#28a745',
                        fontSize: '16px',
                        minWidth: '16px',
                        textAlign: 'center'
                      }}
                    ></i>
                    <span style={{
                      color: 'var(--text-primary)',
                      fontSize: '13px',
                      fontWeight: '400',
                      lineHeight: '1.3',
                      flex: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}>
                      {item.data.fileName}
                    </span>
                    {/* Preview Button */}
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        const isSubtitleFile = /\.(srt|vtt|ass|ssa)$/i.test(item.data.fileName);
                        if (isSubtitleFile && previewLoadingKey !== fileKey) {
                          handlePreview(item.data.mediaId, item.data.fileName);
                        }
                      }}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: previewLoadingKey === fileKey ? 'var(--text-tertiary)' :
                               /\.(srt|vtt|ass|ssa)$/i.test(item.data.fileName) ? 'var(--text-secondary)' : 'transparent',
                        cursor: /\.(srt|vtt|ass|ssa)$/i.test(item.data.fileName) && previewLoadingKey !== fileKey ? 'pointer' : 'default',
                        padding: '6px',
                        borderRadius: '4px',
                        fontSize: '13px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        width: '28px',
                        height: '28px',
                        flexShrink: 0,
                        marginLeft: 'auto',
                        transition: 'all 0.2s ease',
                        pointerEvents: /\.(srt|vtt|ass|ssa)$/i.test(item.data.fileName) ? 'auto' : 'none',
                      }}
                      onMouseEnter={(e) => {
                        if (/\.(srt|vtt|ass|ssa)$/i.test(item.data.fileName) && previewLoadingKey !== fileKey) {
                          e.currentTarget.style.color = 'var(--primary-color)';
                        }
                      }}
                      onMouseLeave={(e) => {
                        if (/\.(srt|vtt|ass|ssa)$/i.test(item.data.fileName)) {
                          e.currentTarget.style.color = 'var(--text-secondary)';
                        }
                      }}
                      title={/\.(srt|vtt|ass|ssa)$/i.test(item.data.fileName) ? 'Preview subtitle' : ''}
                    >
                      {previewLoadingKey === fileKey ? (
                        <i className="fas fa-spinner fa-spin"></i>
                      ) : (
                        <i className="fas fa-eye"></i>
                      )}
                    </div>
                    {/* Download Button */}
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!isDownloading) {
                          handleDownload(item.data.mediaId, item.data.fileName);
                        }
                      }}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: isDownloading ? 'var(--text-tertiary)' : 'var(--primary-color)',
                        cursor: isDownloading ? 'not-allowed' : 'pointer',
                        padding: '6px',
                        borderRadius: '4px',
                        fontSize: '13px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        width: '28px',
                        height: '28px',
                        flexShrink: 0,
                        transition: 'all 0.2s ease'
                      }}
                      onMouseEnter={(e) => {
                        if (!isDownloading) {
                          e.currentTarget.style.background = 'rgba(52, 73, 94, 0.7)';
                          const icon = e.currentTarget.querySelector('i');
                          if (icon) {
                            icon.style.transform = 'scale(1.3)';
                            const isDarkMode = document.documentElement.classList.contains('dark-mode');
                            icon.style.textShadow = isDarkMode
                              ? '0 0 8px rgba(255, 255, 0, 0.6)'
                              : '0 0 8px rgba(0, 150, 255, 0.8)';
                          }
                        }
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = 'transparent';
                        const icon = e.currentTarget.querySelector('i');
                        if (icon) {
                          icon.style.transform = 'scale(1)';
                          icon.style.textShadow = 'none';
                        }
                      }}
                      title={isDownloading ? 'Downloading...' : 'Download file'}
                    >
                      {isDownloading ? (
                        <span style={{
                          display: 'inline-block',
                          width: '12px',
                          height: '12px',
                          border: '2px solid var(--text-tertiary)',
                          borderTop: '2px solid transparent',
                          borderRadius: '50%',
                          animation: 'spin 1s linear infinite'
                        }}></span>
                      ) : (
                        <i className="fas fa-download" style={{
                          transition: 'all 0.2s ease'
                        }}></i>
                      )}
                    </div>
                  </div>
                );
              }
              return <span style={{ padding: '4px 8px' }}>{item.data}</span>;
            }}
            renderItemArrow={({ item, context }) => {
              if (!item.isFolder || !item.children || item.children.length === 0) {
                return <div style={{ width: '16px', minWidth: '16px' }}></div>;
              }
              return (
                <div style={{
                  width: '16px',
                  minWidth: '16px',
                  height: '16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  marginRight: '4px'
                }}>
                  <i
                    className={`fas fa-chevron-${context.isExpanded ? 'down' : 'right'}`}
                    style={{
                      fontSize: '10px',
                      color: 'var(--text-secondary)',
                      transition: 'transform 0.2s ease'
                    }}
                  />
                </div>
              );
            }}
          >
            <Tree treeId="recent-media-tree" rootItem="root" treeLabel="Recent Media" />
          </UncontrolledTreeEnvironment>

          {/* Load More Button */}
          {hasMorePages && recentMedia.length > 0 && (
            <div style={{
              display: 'flex',
              justifyContent: 'center',
              padding: '16px 8px 20px'
            }}>
              <button
                onClick={handleLoadMore}
                disabled={isLoadingMore}
                style={{
                  padding: '10px 24px',
                  backgroundColor: isLoadingMore ? 'var(--bg-tertiary)' : 'var(--bg-primary)',
                  color: isLoadingMore ? 'var(--text-secondary)' : 'var(--primary-color)',
                  border: `1px solid ${isLoadingMore ? 'var(--border-color)' : 'var(--primary-color)'}`,
                  borderRadius: '6px',
                  cursor: isLoadingMore ? 'not-allowed' : 'pointer',
                  fontSize: '13px',
                  fontWeight: '500',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  transition: 'all 0.2s ease'
                }}
                onMouseEnter={(e) => {
                  if (!isLoadingMore) {
                    e.currentTarget.style.backgroundColor = 'var(--primary-color)';
                    e.currentTarget.style.color = 'white';
                  }
                }}
                onMouseLeave={(e) => {
                  if (!isLoadingMore) {
                    e.currentTarget.style.backgroundColor = 'var(--bg-primary)';
                    e.currentTarget.style.color = 'var(--primary-color)';
                  }
                }}
              >
                {isLoadingMore ? (
                  <>
                    <span style={{
                      display: 'inline-block',
                      width: '14px',
                      height: '14px',
                      border: '2px solid var(--text-secondary)',
                      borderTop: '2px solid transparent',
                      borderRadius: '50%',
                      animation: 'spin 1s linear infinite'
                    }}></span>
                    Loading...
                  </>
                ) : (
                  <>
                    <i className="fas fa-chevron-down"></i>
                    Load More
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Subtitle Preview Modal */}
      <SubtitlePreviewModal
        isOpen={previewContent !== null}
        onClose={handlePreviewClose}
        content={previewContent || ''}
        fileName={previewFileName}
        onDownload={handlePreviewDownload}
      />

      {/* Info Section - Collapsible */}
      {showInfoPanel && (
        <div style={{
          background: 'var(--bg-tertiary)',
          padding: '15px',
          borderRadius: '6px',
          border: '1px solid var(--border-color)',
          position: 'relative'
        }}>
          {/* Close Button */}
          <button
            onClick={() => onConfigUpdate?.({ hideRecentMediaInfoPanel: true })}
            style={{
              position: 'absolute',
              top: '10px',
              right: '10px',
              background: 'transparent',
              border: 'none',
              color: 'var(--text-secondary)',
              cursor: 'pointer',
              padding: '4px',
              borderRadius: '3px',
              fontSize: '14px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '24px',
              height: '24px',
              transition: 'all 0.2s ease'
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = 'var(--bg-primary)';
              e.currentTarget.style.color = 'var(--text-primary)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'transparent';
              e.currentTarget.style.color = 'var(--text-secondary)';
            }}
            title="Hide info panel"
          >
            <i className="fas fa-times"></i>
          </button>

          <h4 style={{ margin: '0 0 10px 0', color: 'var(--text-primary)', paddingRight: '30px' }}>
            <i className="fas fa-lightbulb" style={{ marginRight: '6px', color: '#ffc107' }}></i>
            About Recent Media
          </h4>
          <ul style={{ margin: '0', paddingLeft: '20px', color: 'var(--text-secondary)' }}>
            <li>This shows your recent transcription and translation jobs</li>
            <li>Click on folders to expand and see generated files</li>
            <li>Data is cached for better performance</li>
            <li>New jobs automatically refresh this list</li>
          </ul>
        </div>
      )}
    </div>
  );
}

export default RecentMedia;