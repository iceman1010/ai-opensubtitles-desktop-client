import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type { AppConfig } from '../../../shared/appConfig';
import FileSelector from './FileSelector';
import { LanguageInfo, TranscriptionInfo, TranslationInfo, DetectedLanguage, ServicesInfo, ServiceModel, QualityReport, ReadabilityReport } from '../services/api';
import { logger } from '../utils/errorLogger';
import { isFullyOnline, POSSIBLY_SUBMITTED_WARNING } from '../utils/networkUtils';
import { consolidateLanguages, getBestVariantForApi } from '../utils/languageMapper';
import { useAPI } from '../contexts/APIContext';
import { generateFilename } from '../utils/filenameGenerator';
import * as fileFormatsConfig from '../../../shared/fileFormats.json';
import SubtitlePreviewModal from './SubtitlePreviewModal';
import QualityReportModal from './QualityReportModal';
import { track, fileExtension } from '../utils/analytics';

// Cache for file type checks to avoid repeated calculations
const fileTypeCache = new Map<string, { isVideo: boolean; isAudio: boolean; isSubtitle: boolean; timestamp: number }>();
const CACHE_DURATION = 5000; // 5 seconds

const getFileType = (fileName: string) => {
  const cacheKey = fileName.toLowerCase();
  const cached = fileTypeCache.get(cacheKey);
  const now = Date.now();

  if (cached && (now - cached.timestamp) < CACHE_DURATION) {
    return cached;
  }

  const ext = fileName.toLowerCase().split('.').pop();
  const result = {
    isVideo: ext ? fileFormatsConfig.video.includes(ext) : false,
    isAudio: ext ? fileFormatsConfig.audio.includes(ext) : false,
    isSubtitle: ext ? fileFormatsConfig.subtitle.includes(ext) : false,
    timestamp: now
  };

  fileTypeCache.set(cacheKey, result);
  return result;
};

const isSubtitleFile = (fileName: string): boolean => {
  return getFileType(fileName).isSubtitle;
};

const isAudioVideoFile = (fileName: string): boolean => {
  const type = getFileType(fileName);
  return type.isVideo || type.isAudio;
};

const isSupportedFile = (fileName: string): boolean => {
  const type = getFileType(fileName);
  return type.isVideo || type.isAudio || type.isSubtitle;
};

const extractQualityData = (data: unknown): { quality?: QualityReport; readability?: ReadabilityReport; qualityRefund?: number } => {
  const d = data as { quality?: QualityReport; readability?: ReadabilityReport; quality_refund?: number } | undefined;
  return {
    quality: d?.quality,
    readability: d?.readability,
    qualityRefund: typeof d?.quality_refund === 'number' ? d.quality_refund : undefined,
  };
};


interface BatchFile {
  id: string;
  path: string;
  name: string;
  type: 'transcription' | 'translation';
  status: 'pending' | 'detecting' | 'processing' | 'completed' | 'error' | 'skipped';
  detectedLanguage?: DetectedLanguage;
  selectedSourceLanguage?: string; // Specific language variant for translation (e.g., 'en-US' instead of 'en')
  progress?: number;
  error?: string;
  outputPath?: string;
  creditsUsed?: number;
  duration?: number;
  characterCount?: number;
  quality?: QualityReport;
  readability?: ReadabilityReport;
  qualityRefund?: number;
}

type WorkflowMode = 'transcribe-only' | 'transcribe-and-translate';

interface BatchSettings {
  transcriptionModel: string;
  translationModel: string;
  targetLanguage: string;
  outputFormat: string;
  outputDirectory: string;
  useCustomOutputDirectory: boolean;
  workflowMode: WorkflowMode;  // Replaces enableChaining for better UX
  abortOnError: boolean;
  keepIntermediateFiles: boolean;
}

interface BatchScreenProps {
  config: AppConfig;
  setAppProcessing: (processing: boolean, task?: string) => void;
  // Notification function for instant messages (duplicate files, validation errors, etc.)
  // Shows orange notification with info icon instead of blue processing status
  showNotification?: ((message: string, duration?: number) => void) | null;
  pendingFiles?: string[];
  onFilesPending?: () => void;
  isVisible?: boolean;
  onProcessingStateChange?: (isProcessing: boolean) => void;
  onEstimatedCostChange?: (cost: number | null) => void;
}

const BatchScreen: React.FC<BatchScreenProps> = ({ config, setAppProcessing, showNotification, pendingFiles, onFilesPending, isVisible = true, onProcessingStateChange, onEstimatedCostChange }) => {
  const [queue, setQueue] = useState<BatchFile[]>([]);
  const detectionTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const detectionInProgressRef = useRef<Set<string>>(new Set());
  const [batchSettings, setBatchSettings] = useState<BatchSettings>({
    transcriptionModel: '',
    translationModel: '',
    targetLanguage: '',
    outputFormat: fileFormatsConfig.subtitle[0] || 'srt',
    outputDirectory: '',
    useCustomOutputDirectory: false,
    workflowMode: 'transcribe-only',  // Default: transcribe only
    abortOnError: true,
    keepIntermediateFiles: true,
  });

  // Derived value for backward compatibility
  const enableChaining = batchSettings.workflowMode === 'transcribe-and-translate';

  const [isProcessing, setIsProcessing] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [currentFileIndex, setCurrentFileIndex] = useState(-1);
  const [overallProgress, setOverallProgress] = useState(0);
  const [isDetectingLanguages, setIsDetectingLanguages] = useState(false);
  
  // Credit tracking states
  const [batchCreditStats, setBatchCreditStats] = useState({
    totalCreditsUsed: 0,
    creditsPerFile: new Map<string, number>()
  });

  // Batch processing tracking states
  const [batchStats, setBatchStats] = useState<{
    startTime: Date | null;
    endTime: Date | null;
    totalFilesProcessed: number;
    successfulFiles: number;
    outputFiles: string[];
    completedFiles: BatchFile[];
  }>({
    startTime: null,
    endTime: null,
    totalFilesProcessed: 0,
    successfulFiles: 0,
    outputFiles: [],
    completedFiles: []
  });
  const [isDragOverWindow, setIsDragOverWindow] = useState(false);

  const [showCompletionSummary, setShowCompletionSummary] = useState(false);
  const [showLanguageValidationModal, setShowLanguageValidationModal] = useState(false);

  // Quality report state (per-file translation quality modal)
  const [qualityReportFile, setQualityReportFile] = useState<BatchFile | null>(null);

  // Preview state (subtitle preview modal, rendered above the completion summary)
  const [previewContent, setPreviewContent] = useState<string | null>(null);
  const [previewFileName, setPreviewFileName] = useState<string>('');
  
  // API and data states - now using centralized APIContext
  const { 
    isAuthenticated,
    transcriptionInfo: contextTranscriptionInfo,
    translationInfo: contextTranslationInfo,
    detectLanguage,
    checkLanguageDetectionStatus,
    initiateTranscription,
    initiateTranslation,
    checkTranscriptionStatus,
    checkTranslationStatus,
    getTranscriptionLanguagesForApi,
    getTranslationLanguagesForApi,
    getTranslationLanguageNameSync,
    getTranscriptionLanguageNameSync,
    getServicesInfo
  } = useAPI();

  
  const [availableTranslationLanguages, setAvailableTranslationLanguages] = useState<LanguageInfo[]>([]);
  const [isLoadingLanguages, setIsLoadingLanguages] = useState(false);
  const [languagesLoaded, setLanguagesLoaded] = useState(false);
  
  const processingRef = useRef<boolean>(false);
  const shouldStopRef = useRef<boolean>(false);
  const processedPendingFilesRef = useRef<string[]>([]);
  const queueRef = useRef<BatchFile[]>([]);
  const [servicesInfo, setServicesInfo] = useState<ServicesInfo | null>(null);

  // API initialization now handled by APIContext

  // Report processing state changes to parent component
  useEffect(() => {
    onProcessingStateChange?.(isProcessing);
  }, [isProcessing, onProcessingStateChange]);

  // Fetch ServicesInfo for pricing data
  useEffect(() => {
    if (isAuthenticated) {
      getServicesInfo().then(result => {
        if (result.success && result.data) setServicesInfo(result.data);
      });
    }
  }, [isAuthenticated, getServicesInfo]);

  // Fuzzy model name matching (API names may differ from ServicesInfo names)
  const normalizeModelName = useCallback((s: string) => s.replace(/[.\-_]/g, '').toLowerCase(), []);
  const findModelPrice = useCallback((models: ServiceModel[] | undefined, selected: string) =>
    models?.find(m => m.name === selected) ||
    models?.find(m => normalizeModelName(m.name) === normalizeModelName(selected)),
  [normalizeModelName]);

  // Compute accumulated estimated cost for all pending files in queue
  const estimatedCost = useMemo(() => {
    if (!servicesInfo || queue.length === 0 || isProcessing) return null;

    const enableTranslation = batchSettings.workflowMode === 'transcribe-and-translate';
    let total = 0;
    let hasAnyEstimate = false;

    for (const file of queue) {
      if (file.status !== 'pending') continue;

      if (file.type === 'transcription' && file.duration && batchSettings.transcriptionModel) {
        const model = findModelPrice(servicesInfo.Transcription, batchSettings.transcriptionModel);
        if (model && typeof model.price === 'number') {
          total += file.duration * model.price;
          hasAnyEstimate = true;
        }
        if (enableTranslation && batchSettings.translationModel && file.duration) {
          const translationModel = findModelPrice(servicesInfo.Translation, batchSettings.translationModel);
          if (translationModel && typeof translationModel.price === 'number') {
            const estimatedChars = file.duration * 15;
            total += estimatedChars * translationModel.price;
            hasAnyEstimate = true;
          }
        }
      }

      if (file.type === 'translation' && file.characterCount && batchSettings.translationModel) {
        const model = findModelPrice(servicesInfo.Translation, batchSettings.translationModel);
        if (model && typeof model.price === 'number') {
          total += file.characterCount * model.price;
          hasAnyEstimate = true;
        }
      }
    }

    return hasAnyEstimate ? total : null;
  }, [servicesInfo, queue, batchSettings.transcriptionModel, batchSettings.translationModel, batchSettings.workflowMode, isProcessing, findModelPrice]);

  // Propagate estimated cost to parent
  useEffect(() => {
    onEstimatedCostChange?.(estimatedCost);
    return () => { onEstimatedCostChange?.(null); };
  }, [estimatedCost, onEstimatedCostChange]);

  // Handle pending files from MainScreen redirect
  useEffect(() => {
    if (pendingFiles && pendingFiles.length > 0) {
      // Check if we've already processed these exact files
      const filesKey = pendingFiles.join('|');
      const lastProcessedKey = processedPendingFilesRef.current.join('|');
      
      if (filesKey !== lastProcessedKey) {
        logger.debug(2, 'BatchScreen', `Processing ${pendingFiles.length} pending files from MainScreen redirect`);
        processedPendingFilesRef.current = [...pendingFiles];
        
        // Add all pending files to queue
        const processPendingFiles = async () => {
          for (const filePath of pendingFiles) {
            await addFileToQueue(filePath);
          }
          // Clear pending files after processing
          if (onFilesPending) {
            onFilesPending();
          }
        };
        
        processPendingFiles();
      }
    }
  }, [pendingFiles]);

  // Authentication now handled by APIContext

  // Initialize batch settings when API info is available from context and screen is visible
  useEffect(() => {
    if (isVisible && !languagesLoaded && contextTranscriptionInfo && contextTranscriptionInfo.apis.length > 0) {
      // Preferred engine preselection (guarded against server list changes)
      const preferredEngine = config.preferredTranscriptionEngine;
      const defaultModel = preferredEngine && contextTranscriptionInfo.apis.includes(preferredEngine)
        ? preferredEngine
        : contextTranscriptionInfo.apis[0];
      setBatchSettings(prev => ({ ...prev, transcriptionModel: defaultModel }));
      loadLanguagesForTranscriptionModel(defaultModel, contextTranscriptionInfo);
    }
  }, [contextTranscriptionInfo, isVisible, languagesLoaded]);

  useEffect(() => {
    if (isVisible && !languagesLoaded && contextTranslationInfo && contextTranslationInfo.apis.length > 0) {
      // Preferred model preselection (guarded against server list changes)
      const preferredModel = config.preferredTranslationModel;
      const defaultModel = preferredModel && contextTranslationInfo.apis.includes(preferredModel)
        ? preferredModel
        : contextTranslationInfo.apis[0];
      setBatchSettings(prev => ({ ...prev, translationModel: defaultModel }));
      loadLanguagesForTranslationModel(defaultModel, contextTranslationInfo);
    }
  }, [contextTranslationInfo, isVisible, languagesLoaded]);

  // Window-level drag and drop handlers
  useEffect(() => {
    const handleWindowDragEnter = (e: DragEvent) => {
      e.preventDefault();
      if (isProcessing) return;

      // Check if the drag is happening over a FileSelector
      const target = e.target as HTMLElement;
      if (target?.closest('.file-selector') || target?.closest('.file-drop-zone')) {
        return; // Let FileSelector handle this
      }

      setIsDragOverWindow(true);
    };

    const handleWindowDragOver = (e: DragEvent) => {
      e.preventDefault();
      if (isProcessing) return;

      // Check if the drag is happening over a FileSelector
      const target = e.target as HTMLElement;
      if (target?.closest('.file-selector') || target?.closest('.file-drop-zone')) {
        return; // Let FileSelector handle this
      }
    };

    const handleWindowDragLeave = (e: DragEvent) => {
      e.preventDefault();
      // Only hide if we're leaving the window entirely
      if (!e.relatedTarget || !document.contains(e.relatedTarget as Node)) {
        setIsDragOverWindow(false);
      }
    };

    const handleWindowDrop = (e: DragEvent) => {
      e.preventDefault();
      setIsDragOverWindow(false);

      if (isProcessing) return;

      // Check if the drop is happening over a FileSelector
      const target = e.target as HTMLElement;
      if (target?.closest('.file-selector') || target?.closest('.file-drop-zone')) {
        return; // Let FileSelector handle this
      }

      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length > 0) {
        const filePaths = files
          .map(file => window.electronAPI.getFilePath(file))
          .filter((path): path is string => path !== null);

        if (filePaths.length > 0) {
          handleMultipleFileSelect(filePaths);
        }
      }
    };

    // Add listeners to document to capture window-wide events
    document.addEventListener('dragenter', handleWindowDragEnter);
    document.addEventListener('dragover', handleWindowDragOver);
    document.addEventListener('dragleave', handleWindowDragLeave);
    document.addEventListener('drop', handleWindowDrop);

    return () => {
      document.removeEventListener('dragenter', handleWindowDragEnter);
      document.removeEventListener('dragover', handleWindowDragOver);
      document.removeEventListener('dragleave', handleWindowDragLeave);
      document.removeEventListener('drop', handleWindowDrop);
    };
  }, [isProcessing]);

  const loadLanguagesForTranscriptionModel = async (modelId: string, transcriptionData?: TranscriptionInfo) => {
    setIsLoadingLanguages(true);
    try {
      logger.debug(2, 'BatchScreen', `Loading languages for transcription model: ${modelId}`);
      
      // Use provided data or fall back to context
      const dataToUse = transcriptionData || contextTranscriptionInfo;
      
      // Check if we already have the languages data from the initial load
      const transcriptionLanguages = dataToUse?.languages;
      if (transcriptionLanguages && !Array.isArray(transcriptionLanguages) && transcriptionLanguages[modelId]) {
        const modelLanguages = transcriptionLanguages[modelId];
        logger.debug(2, 'BatchScreen', `Using cached languages for transcription model ${modelId}: ${modelLanguages.length} languages`);
      } else {
        // Fetch languages for this specific model
        logger.debug(2, 'BatchScreen', `Fetching languages for transcription model: ${modelId}`);
        const result = await getTranscriptionLanguagesForApi(modelId);
        if (result?.success && result.data) {
          // Languages data fetched successfully
        }
      }
    } catch (error) {
      logger.error('BatchScreen', 'Exception loading transcription languages for model', error);
    } finally {
      setIsLoadingLanguages(false);
      setLanguagesLoaded(true);
    }
  };

  // Resolve the preferred translation language (consolidated id from
  // Preferences) to a concrete language_code for the given translation model.
  // Returns null when the preference doesn't apply to this model or isn't
  // present in the model's language list.
  const resolvePreferredTargetLanguage = (modelId: string, modelLanguages: LanguageInfo[]): string | null => {
    if (config.preferredTranslationModel !== modelId || !config.preferredTranslationLanguage) return null;
    if (!Array.isArray(modelLanguages) || modelLanguages.length === 0) return null;
    const consolidated = consolidateLanguages({ [modelId]: modelLanguages });
    const lang = consolidated.find(l => l.id === config.preferredTranslationLanguage && l.id !== 'auto-detect');
    if (!lang) return null;
    const bestVariant = getBestVariantForApi(lang, modelId);
    if (!bestVariant) return null;
    return modelLanguages.some(l => l.language_code === bestVariant) ? bestVariant : null;
  };

  const loadLanguagesForTranslationModel = async (modelId: string, translationData?: TranslationInfo) => {
    setIsLoadingLanguages(true);
    try {
      logger.debug(2, 'BatchScreen', `Loading languages for translation model: ${modelId}`);
      
      // Use provided data or fall back to context
      const dataToUse = translationData || contextTranslationInfo;
      
      // Check if we already have the languages data from the initial load
      if (dataToUse && dataToUse.languages && dataToUse.languages[modelId]) {
        const modelLanguages = dataToUse.languages[modelId];
        logger.debug(2, 'BatchScreen', `Using cached languages for translation model ${modelId}: ${modelLanguages.length} languages`);
        setAvailableTranslationLanguages(Array.isArray(modelLanguages) ? modelLanguages : []);
        
        // Set default target language if current selection is not available
        const currentTargetLang = batchSettings.targetLanguage;
        const isCurrentLangAvailable = Array.isArray(modelLanguages) && 
          modelLanguages.some(lang => lang.language_code === currentTargetLang);
        
        if (!isCurrentLangAvailable && Array.isArray(modelLanguages) && modelLanguages.length > 0) {
          const preferredLangCode = resolvePreferredTargetLanguage(modelId, modelLanguages);
          const fallbackLang = modelLanguages.find(lang => lang.language_code === 'en') || modelLanguages[0];
          setBatchSettings(prev => ({ ...prev, targetLanguage: preferredLangCode || fallbackLang.language_code }));
        }
      } else {
        // Fetch languages for this specific model
        logger.debug(2, 'BatchScreen', `Fetching languages for translation model: ${modelId}`);
        const result = await getTranslationLanguagesForApi(modelId);
        if (result?.success && result.data) {
          const languagesArray = Array.isArray(result.data) ? result.data : [];
          setAvailableTranslationLanguages(languagesArray);
          
          // Set default target language
          if (languagesArray.length > 0) {
            const preferredLangCode = resolvePreferredTargetLanguage(modelId, languagesArray);
            const fallbackLang = languagesArray.find(lang => lang.language_code === 'en') || languagesArray[0];
            setBatchSettings(prev => ({ ...prev, targetLanguage: preferredLangCode || fallbackLang.language_code }));
          }
        }
      }
    } catch (error) {
      logger.error('BatchScreen', 'Exception loading translation languages for model', error);
    } finally {
      setIsLoadingLanguages(false);
      setLanguagesLoaded(true);
    }
  };

  // Model change handlers
  const handleTranscriptionModelChange = (newModel: string) => {
    setBatchSettings(prev => ({ ...prev, transcriptionModel: newModel }));
    loadLanguagesForTranscriptionModel(newModel);
    // Update source language selections for all transcription files when model changes
    updateSourceLanguageSelectionsForTranscriptionModel(newModel);
  };

  const handleTranslationModelChange = (newModel: string) => {
    setBatchSettings(prev => ({ ...prev, translationModel: newModel }));
    loadLanguagesForTranslationModel(newModel);
    // Update source language selections for all files when model changes
    updateSourceLanguageSelectionsForModel(newModel);
  };

  // Get available source languages that match the detected language prefix, or all if no detection
  const getMatchingSourceLanguages = (detectedLanguageCode: string | null, apiLanguages: LanguageInfo[]): LanguageInfo[] => {
    if (!apiLanguages) return [];
    
    let matching: LanguageInfo[];
    
    if (!detectedLanguageCode) {
      // No language detection result - show all available languages
      matching = [...apiLanguages];
    } else {
      // Find languages that start with the detected language code (e.g., 'en' matches 'en-US', 'en-GB')
      matching = apiLanguages.filter(lang => 
        lang.language_code.toLowerCase().startsWith(detectedLanguageCode.toLowerCase())
      );
    }
    
    // Remove duplicates based on language_name (keep first occurrence with unique language_code)
    const seen = new Set<string>();
    const uniqueByName = matching.filter(lang => {
      const key = lang.language_name.toLowerCase();
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
    
    // Sort alphabetically by language name
    return uniqueByName.sort((a, b) => a.language_name.localeCompare(b.language_name));
  };

  // Auto-select the first matching source language for a detected language
  // If only one language remains after filtering, auto-select it regardless of detection status
  const autoSelectSourceLanguage = (detectedLanguageCode: string | null, apiLanguages: LanguageInfo[]): string | undefined => {
    const matching = getMatchingSourceLanguages(detectedLanguageCode, apiLanguages);
    
    // Auto-select if there's exactly one matching language (the key improvement)
    if (matching.length === 1) {
      return matching[0].language_code;
    }
    
    // Auto-select first match if we have detection results (existing behavior)
    if (detectedLanguageCode && matching.length > 0) {
      return matching[0].language_code;
    }
    
    return undefined;
  };

  const resolveLanguageForApi = (candidate: string | undefined, apiLanguages: LanguageInfo[] | undefined): string => {
    if (!candidate || candidate === 'auto' || !apiLanguages?.length) return candidate || 'auto';
    if (apiLanguages.some(l => l.language_code === candidate)) return candidate;
    const base = candidate.split(/[-_]/)[0].toLowerCase();
    const remapped = apiLanguages.find(l => l.language_code.toLowerCase().split(/[-_]/)[0] === base);
    return remapped?.language_code || 'auto';
  };

  // Update source language selections when translation model changes
  const updateSourceLanguageSelectionsForModel = (newModel: string) => {
    if (!contextTranslationInfo?.languages[newModel]) return;
    
    const apiLanguages = contextTranslationInfo?.languages[newModel];
    
    setQueue(prev => prev.map(file => {
      if (file.type === 'translation') {
        const detectedCode = file.detectedLanguage?.ISO_639_1 || null;
        const selectedSource = autoSelectSourceLanguage(detectedCode, apiLanguages);
        return { ...file, selectedSourceLanguage: selectedSource };
      }
      return file;
    }));
  };

  // Update source language selections when transcription model changes
  const updateSourceLanguageSelectionsForTranscriptionModel = (newModel: string) => {
    const transcriptionLangs = contextTranscriptionInfo?.languages;
    if (!transcriptionLangs || Array.isArray(transcriptionLangs) || !transcriptionLangs[newModel]) return;

    const apiLanguages = transcriptionLangs[newModel];
    
    setQueue(prev => prev.map(file => {
      if (file.type === 'transcription') {
        const detectedCode = file.detectedLanguage?.ISO_639_1 || null;
        const selectedSource = autoSelectSourceLanguage(detectedCode, apiLanguages);
        return { ...file, selectedSourceLanguage: selectedSource };
      }
      return file;
    }));
  };

  // Handle source language selection change for a specific file
  const handleSourceLanguageChange = (fileId: string, selectedLanguage: string) => {
    setQueue(prev => prev.map(file => 
      file.id === fileId ? { ...file, selectedSourceLanguage: selectedLanguage } : file
    ));
  };

  // Helper function to set detected language and auto-select source language
  const setDetectedLanguageForFile = (fileId: string, detectedLanguage: DetectedLanguage) => {
    logger.debug(3, 'BatchScreen', `🔍 setDetectedLanguageForFile called for: ${fileId} language: ${detectedLanguage.name}`);
    setQueue(prev => prev.map(file => {
      if (file.id === fileId) {
        // Auto-select source language if this is a translation file and we have translation model info
        let selectedSourceLanguage = file.selectedSourceLanguage;

        // Get the translation/transcription model to use (either from settings or default to first available)
        const translationModelToUse = batchSettings.translationModel ||
          (contextTranslationInfo?.apis && contextTranslationInfo.apis.length > 0
            ? contextTranslationInfo.apis[0]
            : '');

        const transcriptionModelToUse = batchSettings.transcriptionModel ||
          (contextTranscriptionInfo?.apis && contextTranscriptionInfo.apis.length > 0
            ? contextTranscriptionInfo.apis[0]
            : '');

        logger.debug(2, 'BatchScreen', `Auto-selection check for file: ${file.name}`, {
          fileType: file.type,
          hasTranslationInfo: !!contextTranslationInfo,
          translationModel: batchSettings.translationModel,
          translationModelToUse,
          detectedLanguage: detectedLanguage.ISO_639_1
        });

        if (file.type === 'translation' && contextTranslationInfo && translationModelToUse) {
          const apiLanguages = contextTranslationInfo?.languages[translationModelToUse];
          if (apiLanguages) {
            const languageCode = detectedLanguage.ISO_639_1;
            const matching = getMatchingSourceLanguages(languageCode, apiLanguages);
            selectedSourceLanguage = autoSelectSourceLanguage(languageCode, apiLanguages);
            logger.debug(1, 'BatchScreen', 'Auto-selection result (translation):', {
              detectedLanguage: languageCode,
              matchingCount: matching.length,
              selectedSourceLanguage,
              matchingLanguages: matching.map(l => l.language_code),
              modelUsed: translationModelToUse
            });
          } else {
            logger.debug(1, 'BatchScreen', `No API languages found for translation model: ${translationModelToUse}`);
          }
        } else if (file.type === 'transcription' && contextTranscriptionInfo && transcriptionModelToUse) {
          const transcriptionLangsMap = contextTranscriptionInfo?.languages;
          const apiLanguages = !Array.isArray(transcriptionLangsMap) ? transcriptionLangsMap?.[transcriptionModelToUse] : undefined;
          if (apiLanguages) {
            const languageCode = detectedLanguage.ISO_639_1;
            const matching = getMatchingSourceLanguages(languageCode, apiLanguages);
            selectedSourceLanguage = autoSelectSourceLanguage(languageCode, apiLanguages);
            logger.debug(1, 'BatchScreen', 'Auto-selection result (transcription):', {
              detectedLanguage: languageCode,
              matchingCount: matching.length,
              selectedSourceLanguage,
              matchingLanguages: matching.map(l => l.language_code),
              modelUsed: transcriptionModelToUse
            });
          } else {
            logger.debug(1, 'BatchScreen', `No API languages found for transcription model: ${transcriptionModelToUse}`);
          }
        } else {
          logger.debug(2, 'BatchScreen', 'Auto-selection conditions not met');
        }
        
        return {
          ...file,
          status: 'pending' as const,
          detectedLanguage,
          selectedSourceLanguage
        };
      }
      return file;
    }));
  };

  // Poll for language detection completion (similar to MainScreen)
  const pollLanguageDetection = async (correlationId: string, fileId: string, tempAudioFile: string | null = null): Promise<DetectedLanguage | null> => {
    const startTime = Date.now();
    const pollingInterval = (config.pollingIntervalSeconds || 10) * 1000; // Convert to milliseconds
    const timeoutMs = (config.pollingTimeoutSeconds || 7200) * 1000; // Default 2 hours

    return new Promise((resolve) => {
      const poll = async () => {
        try {
          const elapsedMs = Date.now() - startTime;
          const elapsedSeconds = Math.floor(elapsedMs / 1000);

          if (!isAuthenticated) {
            resolve(null);
            return;
          }

          // Update status with elapsed time
          setAppProcessing(true, `Language detection in progress... (${elapsedSeconds}s elapsed)`);

          const result = await checkLanguageDetectionStatus(correlationId);
          logger.debug(2, 'BatchScreen', `Polling for correlation ${correlationId} (${elapsedSeconds}s elapsed):`, result);

          if (result.status === 'COMPLETED' && result.data?.language) {
            logger.debug(2, 'BatchScreen', `Language detection completed:`, result.data.language);
            setAppProcessing(true, `Language detected: ${result.data.language.name}`);

            // Clean up temp audio file if it exists
            if (tempAudioFile) {
              try {
                await window.electronAPI.deleteFile(tempAudioFile);
              } catch (cleanupError) {
                logger.warn('BatchScreen', 'Failed to cleanup temp audio file after polling:', cleanupError);
              }
            }

            logger.debug(3, 'BatchScreen', `🔍 pollLanguageDetection resolved with language for fileId: ${fileId}`);
            resolve(result.data.language);
          } else if (result.status === 'ERROR') {
            logger.debug(2, 'BatchScreen', `🔍 pollLanguageDetection error for fileId: ${fileId}`, result.errors);
            logger.error('BatchScreen', 'Language detection error:', result.errors);
            setQueue(prev => prev.map(f =>
              f.id === fileId ? {
                ...f,
                status: 'pending' as const,
                error: result.errors?.join(', ') || 'Language detection failed'
              } : f
            ));
            logger.debug(2, 'BatchScreen', `🔍 pollLanguageDetection resolved with null (error) for fileId: ${fileId}`);
            resolve(null);
          } else if (result.status === 'TIMEOUT') {
            logger.error('BatchScreen', 'Language detection timed out');
            setQueue(prev => prev.map(f =>
              f.id === fileId ? {
                ...f,
                status: 'pending' as const,
                error: 'Language detection timed out'
              } : f
            ));
            resolve(null);
          } else if (elapsedMs >= timeoutMs) {
            const timeoutMinutes = Math.floor(timeoutMs / 60000);
            logger.error('BatchScreen', `Language detection polling timeout after ${timeoutMinutes} minutes`);
            setQueue(prev => prev.map(f =>
              f.id === fileId ? {
                ...f,
                status: 'pending' as const,
                error: `Language detection timed out after ${timeoutMinutes} minutes`
              } : f
            ));
            resolve(null);
          } else {
            // Still processing, poll again
            setTimeout(poll, pollingInterval);
          }
        } catch (error) {
          logger.error('BatchScreen', 'Language detection polling error:', error);
          setQueue(prev => prev.map(f =>
            f.id === fileId ? {
              ...f,
              status: 'pending' as const,
              error: `Language detection error: ${error instanceof Error ? error.message : 'Unknown error'}`
            } : f
          ));
          resolve(null);
        }
      };

      poll();
    });
  };

  // Sequential language detection to avoid server overload
  const processLanguageDetectionQueue = useCallback(async (currentQueue?: BatchFile[], isManualDetection: boolean = false) => {
    logger.debug(3, 'BatchScreen', '🔍 processLanguageDetectionQueue called');
    logger.debug(3, 'BatchScreen', `🔍 isDetectingLanguages: ${isDetectingLanguages} isProcessing: ${isProcessing}`);

    // Use the provided queue or get current queue from state
    const queueToProcess = currentQueue || queue;
    logger.debug(3, 'BatchScreen', `🔍 queue length: ${queueToProcess.length}`);
    logger.debug(3, 'BatchScreen', `🔍 isAuthenticated: ${isAuthenticated}`);
    logger.debug(3, 'BatchScreen', '🔍 BatchScreen: queue files:', queueToProcess.map(f => ({
      id: f.id,
      name: f.name,
      status: f.status,
      hasDetectedLanguage: !!f.detectedLanguage
    })));

    if (isDetectingLanguages || isProcessing) {
      logger.debug(2, 'BatchScreen', '🔍 Skipping language detection - already in progress');
      return;
    }

    if (!isAuthenticated) {
      logger.debug(2, 'BatchScreen', '🔍 Skipping language detection - not authenticated');
      return;
    }

    logger.debug(3, 'BatchScreen', '🔍 Setting isDetectingLanguages to true');
    setIsDetectingLanguages(true);
    
    try {
      // Get files that need language detection based on type and settings
      const filesToDetect = queueToProcess.filter(file =>
        file.status === 'pending' && !file.detectedLanguage &&
        (isAudioVideoFile(file.name) ?
          (isManualDetection || (config.autoLanguageDetection ?? false)) :
          true)
      );

      logger.debug(3, 'BatchScreen', `🔍 Files that need detection: ${filesToDetect.length}`);
      logger.debug(3, 'BatchScreen', '🔍 BatchScreen: Files needing detection:', filesToDetect.map(f => ({
        id: f.id,
        name: f.name,
        status: f.status,
        hasDetectedLanguage: !!f.detectedLanguage
      })));

      if (filesToDetect.length === 0) {
        logger.debug(3, 'BatchScreen', '🔍 BatchScreen: No files need language detection - stopping detection process');
        setAppProcessing(true, 'All files already have language detection complete');
        setTimeout(() => setAppProcessing(false), 2000);
        logger.debug(3, 'BatchScreen', '🔍 BatchScreen: Setting isDetectingLanguages to false (no files to detect)');
        setIsDetectingLanguages(false);
        return;
      }

      logger.debug(2, 'BatchScreen', `Starting dynamic language detection for ${filesToDetect.length} initial files`);
      setAppProcessing(true, `Detecting languages dynamically...`);

      // Process files one by one to avoid server overload
      // Use dynamic queue monitoring instead of static snapshot
      while (true) {
        // Find next file that needs detection from current queue
        const currentQueue = queueRef.current;
        const file = currentQueue.find(f =>
          f.status === 'pending' && !f.detectedLanguage &&
          (isAudioVideoFile(f.name) ?
            (isManualDetection || (config.autoLanguageDetection ?? false)) :
            true) &&
          !detectionInProgressRef.current.has(f.id)
        );

        // If no file needs detection, break the loop
        if (!file) {
          logger.debug(3, 'BatchScreen', '🔍 BatchScreen: No more files need detection - exiting loop');
          break;
        }

        logger.debug(3, 'BatchScreen', `🔍 BatchScreen: Processing file: ${file.name}`);

        // Mark as being processed
        detectionInProgressRef.current.add(file.id);

        if (!isAuthenticated) {
          logger.debug(3, 'BatchScreen', '🔍 BatchScreen: Lost authentication, breaking loop');
          break;
        }

        logger.debug(2, 'BatchScreen', `Detecting language for: ${file.name}`);
        setAppProcessing(true, `Detecting language for ${file.name}...`);

        logger.debug(3, 'BatchScreen', '🔍 BatchScreen: Setting file status to "detecting" for:', file.name);
        // Update file status to detecting
        setQueue(prev => prev.map(f =>
          f.id === file.id ? { ...f, status: 'detecting' as const } : f
        ));

        try {
          // Check if file still exists in queue before processing
          logger.debug(3, 'BatchScreen', '🔍 BatchScreen: Checking if file still exists in queue before processing:', file.name);
          const fileStillInQueue = queueRef.current.find(f => f.id === file.id);
          if (!fileStillInQueue) {
            logger.debug(3, 'BatchScreen', '🔍 BatchScreen: File was removed from queue during processing, skipping:', file.name);
            continue;
          }

          // Implement full MainScreen logic: audio extraction + polling
          logger.debug(2, 'BatchScreen', `Starting language detection for ${file.name} at path: ${file.path}`);
          
          let fileToProcess = file.path;
          let tempAudioFile: string | null = null;
          
          // Check if it's a video/audio file that needs audio extraction
          const isVideoOrAudio = isAudioVideoFile(file.name);
          
          if (isVideoOrAudio) {
            logger.debug(2, 'BatchScreen', `Extracting audio for ${file.name}`);
            setAppProcessing(true, `Extracting audio from ${file.name} for language detection...`);
            
            // Extract audio for language detection using configured duration
            const durationSeconds = config.audio_language_detection_time ?? 240;
            const extractedPath = await window.electronAPI.extractAudio(
              file.path,
              undefined, // Let system choose temp path
              undefined, // No progress callback for now
              durationSeconds
            );
            
            if (extractedPath) {
              fileToProcess = extractedPath;
              tempAudioFile = extractedPath;
              logger.debug(2, 'BatchScreen', `Audio extracted for ${file.name}: ${extractedPath}`);
              setAppProcessing(true, `Audio extracted, detecting language for ${file.name}...`);
            } else {
              throw new Error('Failed to extract audio from video file');
            }
          }
          
          const durationSeconds = config.audio_language_detection_time ?? 240;
          const result = await detectLanguage(fileToProcess, durationSeconds);
          logger.debug(2, 'BatchScreen', `Detection result for ${file.name}:`, result);
          
          if (result.data?.language) {
            // Text file - immediate result
            logger.debug(2, 'BatchScreen', `Language detected immediately for ${file.name}:`, result.data.language);
            
            setDetectedLanguageForFile(file.id, result.data.language);
            
            // Clean up temp audio file
            if (tempAudioFile) {
              try {
                await window.electronAPI.deleteFile(tempAudioFile);
              } catch (cleanupError) {
                logger.warn('BatchScreen', 'Failed to cleanup temp audio file:', cleanupError);
              }
            }
          } else if (result.correlation_id) {
            // Audio file - poll for completion
            logger.debug(2, 'BatchScreen', `Language detection needs polling for ${file.name}, correlation ID: ${result.correlation_id}`);
            setAppProcessing(true, `Processing audio for ${file.name}, please wait...`);
            
            logger.debug(3, 'BatchScreen', `🔍 BatchScreen: Calling pollLanguageDetection for file: ${file.name} correlation_id: ${result.correlation_id}`);
            const detectedLanguage = await pollLanguageDetection(result.correlation_id, file.id, tempAudioFile);
            logger.debug(3, 'BatchScreen', `🔍 BatchScreen: pollLanguageDetection returned for file: ${file.name} result: ${detectedLanguage ? detectedLanguage.name : 'null'}`);

            if (detectedLanguage) {
              logger.debug(3, 'BatchScreen', '🔍 BatchScreen: Setting detected language for file:', file.name);
              setDetectedLanguageForFile(file.id, detectedLanguage);
            } else {
              logger.debug(3, 'BatchScreen', '🔍 BatchScreen: No language detected for file:', file.name);
            }
          } else if (result.status === 'ERROR') {
            logger.warn('BatchScreen', `Language detection failed for ${file.name}:`, result.errors);
            
            setQueue(prev => prev.map(f => 
              f.id === file.id ? { 
                ...f, 
                status: 'pending' as const,
                error: result.errors?.[0] || 'Language detection failed'
              } : f
            ));
          } else {
            logger.warn('BatchScreen', `Unexpected result for ${file.name}:`, result);
            
            setQueue(prev => prev.map(f => 
              f.id === file.id ? { 
                ...f, 
                status: 'pending' as const,
                error: 'Unexpected detection result'
              } : f
            ));
          }
        } catch (error) {
          logger.error('BatchScreen', `Language detection error for ${file.name}:`, error);
          
          setQueue(prev => prev.map(f => 
            f.id === file.id ? { 
              ...f, 
              status: 'pending' as const,
              error: `Language detection error: ${error instanceof Error ? error.message : String(error)}`
            } : f
          ));
        }

        // Add delay between requests to avoid overwhelming the server
        await new Promise(resolve => setTimeout(resolve, 1000));
      }

      logger.debug(3, 'BatchScreen', '🔍 BatchScreen: Completed processing all files in detection loop');
      logger.debug(2, 'BatchScreen', 'Sequential language detection completed');
      setAppProcessing(true, 'Language detection completed for all files');

      // Clear status after a brief moment
      setTimeout(() => setAppProcessing(false), 1500);

      // Clear all processing flags
      detectionInProgressRef.current.clear();

    } catch (error) {
      logger.debug(3, 'BatchScreen', '🔍 BatchScreen: Error in language detection queue processing:', error);
      logger.error('BatchScreen', 'Error in language detection queue processing:', error);
      setAppProcessing(true, 'Language detection failed');
      setTimeout(() => setAppProcessing(false), 3000);
    } finally {
      logger.debug(3, 'BatchScreen', '🔍 BatchScreen: Setting isDetectingLanguages to false (finally block)');
      setIsDetectingLanguages(false);
    }
  }, [queue, isDetectingLanguages, isProcessing, isAuthenticated, detectLanguage, checkLanguageDetectionStatus, setAppProcessing, config.autoLanguageDetection]);

  // Trigger language detection when authentication becomes available (only if auto-detection is enabled)
  useEffect(() => {
    logger.debug(3, 'BatchScreen', '🔍 useEffect for auth/queue changes triggered');
    logger.debug(3, 'BatchScreen', `🔍 isAuthenticated: ${isAuthenticated} queue.length: ${queue.length} autoDetection: ${config.autoLanguageDetection}`);

    if (isAuthenticated && queue.length > 0) {
      const filesToDetect = queue.filter(file =>
        file.status === 'pending' && !file.detectedLanguage &&
        (isAudioVideoFile(file.name) ? (config.autoLanguageDetection ?? false) : true)
      );
      logger.debug(3, 'BatchScreen', '🔍 BatchScreen: filesToDetect in useEffect:', filesToDetect.length);
      if (filesToDetect.length > 0) {
        logger.debug(3, 'BatchScreen', '🔍 BatchScreen: Authentication available and auto-detection enabled, triggering language detection for existing files');
        processLanguageDetectionQueue();
      } else {
        logger.debug(3, 'BatchScreen', '🔍 BatchScreen: No files need detection in useEffect');
      }
    } else {
      logger.debug(3, 'BatchScreen', '🔍 useEffect conditions not met - not triggering detection');
    }
  }, [isAuthenticated, queue, config.autoLanguageDetection]);

  // Cleanup timeout on unmount
  useEffect(() => {
    return () => {
      if (detectionTimeoutRef.current) {
        clearTimeout(detectionTimeoutRef.current);
      }
    };
  }, []);

  // ── Preview helpers ──
  // Reads the output file from disk (files are written directly during batch processing)
  // and opens it in the subtitle preview modal.
  // NOTE: readTextFile IPC returns { content, fileName }, not a plain string.
  const handlePreviewFile = useCallback(async (filePath: string) => {
    try {
      const result = await window.electronAPI?.readTextFile(filePath);
      if (result?.content) {
        setPreviewContent(result.content);
        setPreviewFileName(filePath.split(/[/\\]/).pop() || filePath);
      } else {
        logger.error('BatchScreen', `Preview: output file is empty or unreadable: ${filePath}`);
      }
    } catch (error: any) {
      logger.error('BatchScreen', 'Preview: failed to read output file:', error);
    }
  }, []);

  const handlePreviewClose = useCallback(() => {
    setPreviewContent(null);
    setPreviewFileName('');
  }, []);

  const handlePreviewDownload = useCallback(async () => {
    if (previewContent && previewFileName) {
      const savedPath = await window.electronAPI?.saveFile(previewContent, previewFileName);
      if (savedPath) {
        track('result_downloaded', { source: 'job_preview' });
      }
    }
  }, [previewContent, previewFileName]);

  // ── Quality report helpers ──
  const handleShowQualityReport = useCallback((file: BatchFile) => {
    setQualityReportFile(file);
  }, []);

  const handleQualityReportClose = useCallback(() => {
    setQualityReportFile(null);
  }, []);

  // Save a copy of an output file to a user-chosen location via the save dialog
  const handleDownloadFile = useCallback(async (filePath: string) => {
    try {
      const result = await window.electronAPI?.readTextFile(filePath);
      if (result?.content) {
        const baseName = filePath.split(/[/\\]/).pop() || filePath;
        const savedPath = await window.electronAPI?.saveFile(result.content, baseName);
        if (savedPath) {
          track('result_downloaded', { source: 'job_page' });
        }
      }
    } catch (error: any) {
      logger.error('BatchScreen', 'Download: failed to read/save output file:', error);
    }
  }, []);

  // Keep queueRef in sync with queue state for dynamic queue monitoring
  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  // File selection handlers
  const handleSingleFileSelect = async (filePath: string) => {
    if (filePath) {
      await addFileToQueue(filePath);
    }
  };

  const handleMultipleFileSelect = async (filePaths: string[]) => {
    for (const filePath of filePaths) {
      await addFileToQueue(filePath);
    }
  };



  // Analyze file for cost estimation
  const analyzeFileForCost = async (filePath: string, fileId: string, fileType: 'transcription' | 'translation') => {
    try {
      if (fileType === 'transcription') {
        const mediaInfo = await window.electronAPI.getMediaInfo(filePath);
        if (mediaInfo.duration) {
          setQueue(prev => prev.map(f => f.id === fileId ? { ...f, duration: mediaInfo.duration } : f));
        }
      } else {
        const textFile = await window.electronAPI.readTextFile(filePath);
        const { parseSubtitleFile } = await import('../utils/subtitleParser');
        const subtitleInfo = parseSubtitleFile(textFile.content, textFile.fileName);
        if (subtitleInfo.characterCount > 0) {
          setQueue(prev => prev.map(f => f.id === fileId ? { ...f, characterCount: subtitleInfo.characterCount } : f));
        }
      }
    } catch (error) {
      logger.warn('BatchScreen', `Could not analyze ${filePath} for cost estimation`, error);
    }
  };

  const addFileToQueue = async (filePath: string) => {
    const fileName = await window.electronAPI.getBaseName(filePath);

    if (!isSupportedFile(fileName)) {
      logger.warn('BatchScreen', `Unsupported file format: ${fileName}`);
      return;
    }

    // Check for duplicate files in queue
    const isDuplicate = queue.some(file => file.path === filePath);
    if (isDuplicate) {
      logger.debug(2, 'BatchScreen', `Duplicate file skipped: ${fileName}`);

      // Use notification system instead of processing status for instant messages
      // This shows orange info icon instead of blue spinning icon
      if (showNotification) {
        showNotification("Duplicate file skipped", 2000);
      } else {
        // Fallback to processing status if notification system not available
        setAppProcessing(true, "Duplicate file skipped");
        setTimeout(() => setAppProcessing(false), 2000);
      }
      return;
    }

    const fileType = isSubtitleFile(fileName) ? 'translation' : 'transcription';
    track('file_selected', {
      file_format: fileExtension(fileName),
      job_type: fileType === 'transcription' ? 'transcribe' : 'translate',
    });
    logger.debug(3, 'BatchScreen', 'BatchScreen: File type detection:', {
      fileName,
      isSubtitle: isSubtitleFile(fileName),
      isAudioVideo: isAudioVideoFile(fileName),
      detectedType: fileType
    });

    const newFile: BatchFile = {
      id: `${Date.now()}-${Math.random()}`,
      path: filePath,
      name: fileName,
      type: fileType,
      status: 'pending'
    };

    setQueue(prev => {
      const updatedQueue = [...prev, newFile];
      logger.debug(3, 'BatchScreen', 'BatchScreen: File added to queue:', newFile);
      logger.debug(3, 'BatchScreen', 'BatchScreen: Updated queue length:', updatedQueue.length);
      
      // Trigger sequential language detection after a short delay
      // For audio/video files: only if auto-detection is enabled
      // For subtitle files: always detect language
      const shouldDetect = isAudioVideoFile(newFile.name)
        ? (config.autoLanguageDetection ?? false)
        : true;

      if (shouldDetect) {
        // Debounce detection triggers to prevent duplicate calls
        if (detectionTimeoutRef.current) {
          clearTimeout(detectionTimeoutRef.current);
        }
        detectionTimeoutRef.current = setTimeout(() => {
          logger.debug(3, 'BatchScreen', `BatchScreen: Triggering language detection queue processing for ${isAudioVideoFile(newFile.name) ? 'audio/video' : 'subtitle'} file`);
          // Use setTimeout to avoid setState during render and pass the updated queue
          setTimeout(() => processLanguageDetectionQueue(updatedQueue), 0);
        }, 200);
      } else {
        logger.debug(3, 'BatchScreen', 'BatchScreen: Auto-detection disabled for audio/video files, skipping automatic language detection for new file');
      }
      return updatedQueue;
    });

    // Analyze file for cost estimation (async, updates queue when done)
    analyzeFileForCost(filePath, newFile.id, fileType);
  };


  // Queue management
  const removeFromQueue = (fileId: string) => {
    logger.debug(3, 'BatchScreen', '🔍 BatchScreen: removeFromQueue called for fileId:', fileId);
    setQueue(prev => {
      const beforeLength = prev.length;
      const filtered = prev.filter(file => file.id !== fileId);
      logger.debug(3, 'BatchScreen', `🔍 BatchScreen: Queue length before removal: ${beforeLength} after removal: ${filtered.length}`);
      return filtered;
    });
  };

  const clearQueue = () => {
    if (!isProcessing) {
      setQueue([]);
    }
  };

  const moveFileUp = (index: number) => {
    if (index > 0 && !isProcessing) {
      setQueue(prev => {
        const newQueue = [...prev];
        [newQueue[index - 1], newQueue[index]] = [newQueue[index], newQueue[index - 1]];
        return newQueue;
      });
    }
  };

  const moveFileDown = (index: number) => {
    if (index < queue.length - 1 && !isProcessing) {
      setQueue(prev => {
        const newQueue = [...prev];
        [newQueue[index], newQueue[index + 1]] = [newQueue[index + 1], newQueue[index]];
        return newQueue;
      });
    }
  };

  // Determine what file types are in the queue to enable/disable UI sections
  const queueAnalysis = {
    hasTranscriptionFiles: queue.some(f => f.type === 'transcription'),
    hasTranslationFiles: queue.some(f => f.type === 'translation'),
    totalFiles: queue.length
  };

  // UI logic based on queue content
  const uiState = {
    // Transcription settings enabled when we have transcription files
    transcriptionEnabled: queueAnalysis.hasTranscriptionFiles,
    // Translation enabled when we have translation files OR when chaining is enabled with transcription files
    translationEnabled: queueAnalysis.hasTranslationFiles || (enableChaining && queueAnalysis.hasTranscriptionFiles),
    // Workflow selection only relevant when we have transcription files
    chainingEnabled: queueAnalysis.hasTranscriptionFiles,
    // Workflow should reset to transcribe-only when we only have translation files
    shouldDisableChaining: queueAnalysis.hasTranslationFiles && !queueAnalysis.hasTranscriptionFiles
  };

  // Auto-reset workflow mode when we only have translation files
  React.useEffect(() => {
    if (uiState.shouldDisableChaining && enableChaining) {
      setBatchSettings(prev => ({ ...prev, workflowMode: 'transcribe-only' }));
    }
  }, [uiState.shouldDisableChaining, enableChaining]);

  // Credit tracking helper functions
  const updateFileCredits = (fileId: string, creditsUsed: number) => {
    // Update file-level credit tracking
    setQueue(prev => prev.map(f => 
      f.id === fileId ? { ...f, creditsUsed } : f
    ));

    // Update batch-level credit tracking
    setBatchCreditStats(prev => {
      const newCreditsPerFile = new Map(prev.creditsPerFile);
      newCreditsPerFile.set(fileId, creditsUsed);
      
      const totalCreditsUsed = Array.from(newCreditsPerFile.values()).reduce((sum, credits) => sum + credits, 0);
      
      return {
        totalCreditsUsed,
        creditsPerFile: newCreditsPerFile
      };
    });
  };

  const resetCreditTracking = () => {
    setBatchCreditStats({
      totalCreditsUsed: 0,
      creditsPerFile: new Map()
    });
    
    // Clear credits from all files
    setQueue(prev => prev.map(f => ({ ...f, creditsUsed: undefined })));
  };

  const resetBatchStats = () => {
    setBatchStats({
      startTime: null,
      endTime: null,
      totalFilesProcessed: 0,
      successfulFiles: 0,
      outputFiles: [],
      completedFiles: []
    });
  };

  const addOutputFile = (filePath: string, qualityData: Partial<BatchFile> = {}) => {
    setBatchStats(prev => ({
      ...prev,
      outputFiles: [...prev.outputFiles, filePath],
      completedFiles: [...prev.completedFiles, { outputPath: filePath, ...qualityData } as BatchFile]
    }));
  };

  // Validation function to check for missing source languages
  const validateLanguageSelection = (): { isValid: boolean; missingLanguageFiles: BatchFile[] } => {
    const missingLanguageFiles = queue.filter(file => {
      // Only audio/video files need language selection for transcription/translation
      if (!isAudioVideoFile(file.name)) {
        return false; // Subtitle files auto-detect language, no manual selection needed
      }

      // Check if file needs language selection but doesn't have it
      return file.status === 'pending' && !file.selectedSourceLanguage;
    });

    return {
      isValid: missingLanguageFiles.length === 0,
      missingLanguageFiles
    };
  };

  // Batch processing functions
  const startBatchProcessing = async () => {
    // Re-entrancy guard: a rapid double-click before React re-renders the
    // Start button into Stop could otherwise launch two concurrent driver
    // loops and submit every file in the queue twice (duplicate charges).
    if (processingRef.current) {
      logger.warn('BatchScreen', 'Batch processing already running, ignoring duplicate start request');
      return;
    }

    if (queue.length === 0 || !isAuthenticated) return;

    // Validate language selection before starting
    const validation = validateLanguageSelection();
    if (!validation.isValid) {
      setShowLanguageValidationModal(true);
      return;
    }

    setIsProcessing(true);
    setIsPaused(false);
    setCurrentFileIndex(0);
    setOverallProgress(0);
    processingRef.current = true;
    shouldStopRef.current = false;
    resetCreditTracking(); // Reset credit tracking for new batch
    resetBatchStats(); // Reset batch statistics

    // Prevent system sleep during batch processing
    try {
      const sleepPrevented = await window.electronAPI.preventSystemSleep();
      if (sleepPrevented) {
        logger.debug(3, 'BatchScreen', 'System sleep prevention activated for batch processing');
      } else {
        logger.warn('BatchScreen', 'Failed to prevent system sleep during batch processing');
      }
    } catch (error) {
      logger.warn('BatchScreen', 'Error preventing system sleep during batch processing:', error);
    }
    const originalQueue = [...queue]; // Capture original queue to avoid issues with queue changes
    const totalFiles = originalQueue.length; // Store original queue length for progress calculation
    
    // Initialize batch stats
    setBatchStats(prev => ({
      ...prev,
      startTime: new Date(),
      totalFilesProcessed: totalFiles
    }));
    
    setAppProcessing(true, `Starting batch processing of ${totalFiles} files...`);

    logger.info('BatchScreen', 'Starting batch processing', {
      queueLength: totalFiles,
      transcriptionModel: batchSettings.transcriptionModel,
      translationModel: batchSettings.translationModel,
      workflowMode: batchSettings.workflowMode,
      enableChaining  // Derived from workflowMode
    });

    try {
      for (let i = 0; i < originalQueue.length; i++) {
        if (shouldStopRef.current) break;

        while (isPaused && !shouldStopRef.current) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }

        if (shouldStopRef.current) break;

        setCurrentFileIndex(i);
        const file = originalQueue[i];

        // Update file status to processing
        setQueue(prev => prev.map(f => 
          f.id === file.id ? { ...f, status: 'processing' as const, progress: 0 } : f
        ));

        await processFile(file, i);

        // Update overall progress
        const progress = Math.round(((i + 1) / totalFiles) * 100);
        setOverallProgress(progress);
        setAppProcessing(true, `Batch processing: ${i + 1}/${totalFiles} files completed (${progress}%)`);
      }

      logger.info('BatchScreen', 'Batch processing completed');
      
      // Finalize batch stats
      setBatchStats(prev => ({
        ...prev,
        endTime: new Date(),
        successfulFiles: queue.filter(f => f.status === 'completed').length
      }));
      
      const completionMessage = batchCreditStats.totalCreditsUsed > 0 
        ? `Batch processing completed successfully! (${batchCreditStats.totalCreditsUsed} credits used)`
        : 'Batch processing completed successfully!';
      setAppProcessing(true, completionMessage);
      
      // Show completion summary popup
      setShowCompletionSummary(true);
      
      setTimeout(() => setAppProcessing(false), 3000);
    } catch (error) {
      logger.error('BatchScreen', 'Batch processing failed', error);
      setAppProcessing(true, 'Batch processing failed');
      setTimeout(() => setAppProcessing(false), 3000);
    } finally {
      setIsProcessing(false);
      setIsPaused(false);
      setCurrentFileIndex(-1);
      processingRef.current = false;

      // Allow system sleep when batch processing completes
      try {
        const sleepAllowed = await window.electronAPI.allowSystemSleep();
        if (sleepAllowed) {
          logger.debug(3, 'BatchScreen', 'System sleep prevention deactivated after batch completion');
        } else {
          logger.warn('BatchScreen', 'Failed to allow system sleep after batch completion');
        }
      } catch (error) {
        logger.warn('BatchScreen', 'Error allowing system sleep after batch completion:', error);
      }
    }
  };

  const processFile = async (file: BatchFile, index: number) => {
    try {
      logger.debug(2, 'BatchScreen', `Processing file ${index + 1}/${queue.length}: ${file.name}`);
      setAppProcessing(true, `Processing file ${index + 1}/${queue.length}: ${file.name}`);

      if (file.type === 'transcription') {
        await processTranscriptionFile(file, index);
      } else if (file.type === 'translation') {
        await processTranslationFile(file, index);
      }

      // Mark file as completed
      setQueue(prev => prev.map(f => 
        f.id === file.id ? { ...f, status: 'completed' as const, progress: 100 } : f
      ));

      // Remove completed file after a short delay to let user see the completion (if enabled)
      if (config.autoRemoveCompletedFiles) {
        setTimeout(() => {
          setQueue(prev => prev.filter(f => f.id !== file.id));
        }, 2000); // 2 second delay
      }

    } catch (error) {
      logger.error('BatchScreen', `Failed to process file: ${file.name}`, error);

      // Ambiguous initiation failure: the task may still have been created
      // and charged server-side — warn before the user retries the file.
      let fileError = error instanceof Error ? error.message : 'Processing failed';
      if ((error as any).possiblySubmitted) {
        fileError += ` ${POSSIBLY_SUBMITTED_WARNING}`;
      }

      setQueue(prev => prev.map(f => 
        f.id === file.id ? { 
          ...f, 
          status: 'error' as const, 
          error: fileError
        } : f
      ));

      if (batchSettings.abortOnError) {
        throw error;
      }
    }
  };

  const processTranscriptionFile = async (file: BatchFile, _index: number) => {
    if (!isAuthenticated) throw new Error('API not authenticated');

    let fileToProcess = file.path;
    let tempAudioFile: string | null = null;

    try {
      // Step 1: Extract/convert audio if needed (same logic as MainScreen)
      setQueue(prev => prev.map(f =>
        f.id === file.id ? { ...f, status: 'processing' as const, progress: 5 } : f
      ));

      // Check if the file is a video and needs audio extraction
      const mediaInfo = await window.electronAPI.getMediaInfo(file.path);

      if (mediaInfo.hasVideo && mediaInfo.hasAudio) {
        setAppProcessing(true, `Extracting audio from video for ${file.name}...`);

        // Extract audio from video
        try {
          tempAudioFile = await window.electronAPI.extractAudio(file.path);
          fileToProcess = tempAudioFile!;
          setAppProcessing(true, `Audio extraction completed for ${file.name}. Starting transcription...`);
        } catch (error) {
          throw new Error(`Audio extraction failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (mediaInfo.hasAudio && !mediaInfo.hasVideo) {
        // It's already an audio file, but may need conversion
        const needsConversion = (fileName: string): boolean => {
          const ext = fileName.toLowerCase().split('.').pop();
          const supportedAudioFormats = ['mp3', 'wav', 'flac', 'm4a'];
          return ext ? !supportedAudioFormats.includes(ext) : false;
        };

        if (needsConversion(file.path)) {
          setAppProcessing(true, `Converting audio format for ${file.name}...`);

          try {
            tempAudioFile = await window.electronAPI.convertAudio(file.path);
            fileToProcess = tempAudioFile!;
            setAppProcessing(true, `Audio conversion completed for ${file.name}. Starting transcription...`);
          } catch (error) {
            throw new Error(`Audio conversion failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else {
          setAppProcessing(true, `Starting transcription for ${file.name}...`);
        }
      } else {
        setAppProcessing(true, `Starting transcription for ${file.name}...`);
      }

      // Step 2: Initiate transcription with processed file
      setQueue(prev => prev.map(f =>
        f.id === file.id ? { ...f, status: 'processing' as const, progress: 10 } : f
      ));
      setAppProcessing(true, `Initiating transcription for ${file.name}...`);

      const transcriptionLangsMap = contextTranscriptionInfo?.languages;
      const transcriptionApiLanguages = transcriptionLangsMap && !Array.isArray(transcriptionLangsMap)
        ? transcriptionLangsMap[batchSettings.transcriptionModel]
        : undefined;

      const transcriptionLang = resolveLanguageForApi(
        file.selectedSourceLanguage || file.detectedLanguage?.ISO_639_1,
        transcriptionApiLanguages
      );

      const transcriptionInitResult = await initiateTranscription(fileToProcess, {
        language: transcriptionLang,
        api: batchSettings.transcriptionModel,
        returnContent: true
      });

    if (transcriptionInitResult.status === 'ERROR') {
      setAppProcessing(true, `Transcription initiation failed for ${file.name}`);
      const initiationError = new Error(transcriptionInitResult.errors?.join(', ') || 'Transcription initiation failed');
      if (transcriptionInitResult.possiblySubmitted) {
        (initiationError as any).possiblySubmitted = true;
      }
      throw initiationError;
    }

    const transcriptionSubmittedAt = Date.now();
    track('job_submitted', {
      job_type: 'transcribe',
      model: batchSettings.transcriptionModel,
      language: transcriptionLang || '',
    });

    // Step 2: Poll for transcription completion
    let transcriptionResult;
    if (transcriptionInitResult.status === 'COMPLETED' && transcriptionInitResult.translation) {
      // Immediate completion - extract credits
      if (transcriptionInitResult.data && typeof transcriptionInitResult.data.total_price === 'number' && transcriptionInitResult.data.total_price > 0) {
        updateFileCredits(file.id, transcriptionInitResult.data.total_price);
        logger.debug(2, 'BatchScreen', `Credits used for immediate transcription of ${file.name}: ${transcriptionInitResult.data.total_price}`);
      }
      
      setAppProcessing(true, `Transcription completed instantly for ${file.name}`);
      transcriptionResult = transcriptionInitResult;
    } else if (transcriptionInitResult.correlation_id) {
      // Need to poll
      setQueue(prev => prev.map(f => 
        f.id === file.id ? { ...f, progress: 25 } : f
      ));
      setAppProcessing(true, `Transcription in progress for ${file.name}, polling for results...`);
      
      transcriptionResult = await pollForCompletion(transcriptionInitResult.correlation_id, 'transcription', file);
    } else {
      throw new Error('No correlation ID received for transcription');
    }

    track('job_completed', {
      job_type: 'transcribe',
      credits_spent: typeof transcriptionResult.data?.total_price === 'number' ? transcriptionResult.data.total_price : 0,
      duration_s: Math.max(0, Math.round((Date.now() - transcriptionSubmittedAt) / 1000)),
    });

    let outputContent = transcriptionResult.translation || transcriptionResult.data?.return_content;
    
    // Step 3: Translation (if chaining enabled)
    let translationQuality: { quality?: QualityReport; readability?: ReadabilityReport; qualityRefund?: number } = {};
    if (enableChaining && outputContent) {
      setQueue(prev => prev.map(f => 
        f.id === file.id ? { ...f, progress: 60 } : f
      ));
      setAppProcessing(true, `Starting translation chain for ${file.name}...`);

      // Save transcription result to temporary file for translation
      const tempFileName = await generateOutputFileName(file.path, 'transcription', file.selectedSourceLanguage || file.detectedLanguage?.ISO_639_1);
      await writeFileDirectly(outputContent, tempFileName);
      setAppProcessing(true, `Initiating translation for ${file.name}...`);
      
      const translationApiLanguages = contextTranslationInfo?.languages[batchSettings.translationModel];

      const chainSourceLang = resolveLanguageForApi(
        file.selectedSourceLanguage || file.detectedLanguage?.ISO_639_1,
        translationApiLanguages
      );

      const translationInitResult = await initiateTranslation(tempFileName, {
        translateFrom: chainSourceLang,
        translateTo: batchSettings.targetLanguage,
        api: batchSettings.translationModel,
        returnContent: true
      });

      if (translationInitResult.status === 'ERROR') {
        setAppProcessing(true, `Translation initiation failed for ${file.name}`);
        const initiationError = new Error(translationInitResult.errors?.join(', ') || 'Translation initiation failed');
        if (translationInitResult.possiblySubmitted) {
          (initiationError as any).possiblySubmitted = true;
        }
        throw initiationError;
      }

      const chainSubmittedAt = Date.now();
      track('job_submitted', {
        job_type: 'translate',
        model: batchSettings.translationModel,
        source_lang: chainSourceLang || '',
        target_lang: batchSettings.targetLanguage,
      });

      // Poll for translation completion
      let translationResult;
      if (translationInitResult.status === 'COMPLETED' && translationInitResult.translation) {
        // Immediate completion - extract credits for translation
        if (translationInitResult.data && typeof translationInitResult.data.total_price === 'number' && translationInitResult.data.total_price > 0) {
          // For chained operations, add to existing credits rather than replace
          const existingCredits = batchCreditStats.creditsPerFile.get(file.id) || 0;
          updateFileCredits(file.id, existingCredits + translationInitResult.data.total_price);
          logger.debug(2, 'BatchScreen', `Credits used for immediate translation of ${file.name}: ${translationInitResult.data.total_price}`);
        }
        
        setAppProcessing(true, `Translation completed instantly for ${file.name}`);
        translationResult = translationInitResult;
      } else if (translationInitResult.correlation_id) {
        setQueue(prev => prev.map(f => 
          f.id === file.id ? { ...f, progress: 80 } : f
        ));
        setAppProcessing(true, `Translation in progress for ${file.name}, polling for results...`);
        
        translationResult = await pollForCompletion(translationInitResult.correlation_id, 'translation', file);
      } else {
        throw new Error('No correlation ID received for translation');
      }

      track('job_completed', {
        job_type: 'translate',
        credits_spent: typeof translationResult.data?.total_price === 'number' ? translationResult.data.total_price : 0,
        duration_s: Math.max(0, Math.round((Date.now() - chainSubmittedAt) / 1000)),
      });

      outputContent = translationResult.translation || translationResult.data?.return_content;
      translationQuality = extractQualityData(translationResult?.data);

      // Clean up intermediate file if not keeping them
      if (!batchSettings.keepIntermediateFiles) {
        try {
          await window.electronAPI.deleteFile(tempFileName);
          logger.debug(2, 'BatchScreen', `Cleaned up temporary file: ${tempFileName}`);
        } catch (cleanupError) {
          logger.warn('BatchScreen', 'Failed to cleanup intermediate file', cleanupError);
        }
      }
    } else {
      translationQuality = extractQualityData(transcriptionResult?.data);
    }

    // Save final output
    if (outputContent) {
      const type = enableChaining ? 'translation' : 'transcription';
      const targetLang = enableChaining ? batchSettings.targetLanguage : (file.selectedSourceLanguage || file.detectedLanguage?.ISO_639_1);
      const outputPath = await generateOutputFileName(file.path, type, targetLang);
      const savedPath = await writeFileDirectly(outputContent, outputPath);

      logger.info('BatchScreen', `File saved: ${savedPath}`);
      addOutputFile(savedPath, translationQuality); // Track output file for summary

      // Update file with final output path
      setQueue(prev => prev.map(f =>
        f.id === file.id ? { ...f, outputPath: savedPath, progress: 100, ...translationQuality } : f
      ));
    }

    } catch (error) {
      throw error;
    } finally {
      // Clean up temporary audio file after all processing is complete (matches MainScreen pattern)
      if (tempAudioFile && tempAudioFile !== file.path) {
        try {
          await window.electronAPI.deleteFile(tempAudioFile);
          logger.debug(2, 'BatchScreen', `Cleaned up temporary audio file: ${tempAudioFile}`);
        } catch (cleanupError) {
          logger.warn('BatchScreen', 'Failed to cleanup temporary audio file', cleanupError);
        }
      }
    }
  };

  const processTranslationFile = async (file: BatchFile, _index: number) => {
    if (!isAuthenticated) throw new Error('API not authenticated');

    // Step 1: Initiate translation
    setQueue(prev => prev.map(f => 
      f.id === file.id ? { ...f, status: 'processing' as const, progress: 10 } : f
    ));
    setAppProcessing(true, `Initiating translation for ${file.name}...`);

    const standaloneTranslationApiLanguages = contextTranslationInfo?.languages[batchSettings.translationModel];

    const standaloneSourceLang = resolveLanguageForApi(
      file.selectedSourceLanguage || file.detectedLanguage?.ISO_639_1,
      standaloneTranslationApiLanguages
    );

    const translationInitResult = await initiateTranslation(file.path, {
      translateFrom: standaloneSourceLang,
      translateTo: batchSettings.targetLanguage,
      api: batchSettings.translationModel,
      returnContent: true
    });

    if (translationInitResult.status === 'ERROR') {
      setAppProcessing(true, `Translation initiation failed for ${file.name}`);
      const initiationError = new Error(translationInitResult.errors?.join(', ') || 'Translation initiation failed');
      if (translationInitResult.possiblySubmitted) {
        (initiationError as any).possiblySubmitted = true;
      }
      throw initiationError;
    }

    const standaloneSubmittedAt = Date.now();
    track('job_submitted', {
      job_type: 'translate',
      model: batchSettings.translationModel,
      source_lang: standaloneSourceLang || '',
      target_lang: batchSettings.targetLanguage,
    });

    // Step 2: Poll for completion or handle immediate result
    let translationResult;
    if (translationInitResult.status === 'COMPLETED' && translationInitResult.translation) {
      // Immediate completion - extract credits
      if (translationInitResult.data && typeof translationInitResult.data.total_price === 'number' && translationInitResult.data.total_price > 0) {
        updateFileCredits(file.id, translationInitResult.data.total_price);
        logger.debug(2, 'BatchScreen', `Credits used for immediate standalone translation of ${file.name}: ${translationInitResult.data.total_price}`);
      }
      
      setAppProcessing(true, `Translation completed instantly for ${file.name}`);
      translationResult = translationInitResult;
    } else if (translationInitResult.correlation_id) {
      // Need to poll
      setQueue(prev => prev.map(f => 
        f.id === file.id ? { ...f, progress: 50 } : f
      ));
      setAppProcessing(true, `Translation in progress for ${file.name}, polling for results...`);
      
      translationResult = await pollForCompletion(translationInitResult.correlation_id, 'translation', file);
    } else {
      throw new Error('No correlation ID received for translation');
    }

    track('job_completed', {
      job_type: 'translate',
      credits_spent: typeof translationResult.data?.total_price === 'number' ? translationResult.data.total_price : 0,
      duration_s: Math.max(0, Math.round((Date.now() - standaloneSubmittedAt) / 1000)),
    });

    // Save output
    const outputContent = translationResult.translation || translationResult.data?.return_content;
    if (outputContent) {
      const outputPath = await generateOutputFileName(file.path, 'translation', batchSettings.targetLanguage);
      const savedPath = await writeFileDirectly(outputContent, outputPath);
      
      const qualityData = extractQualityData(translationResult?.data);

      logger.info('BatchScreen', `File saved: ${savedPath}`);
      addOutputFile(savedPath, qualityData); // Track output file for summary
      
      // Update file with output path
      setQueue(prev => prev.map(f => 
        f.id === file.id ? { ...f, outputPath: savedPath, progress: 100, ...qualityData } : f
      ));
    }
  };

  const pollForCompletion = async (correlationId: string, type: 'transcription' | 'translation', file: BatchFile): Promise<any> => {
    const startTime = Date.now();
    const pollingInterval = (config.pollingIntervalSeconds || 10) * 1000; // Convert to milliseconds
    const timeoutMs = (config.pollingTimeoutSeconds || 7200) * 1000; // Default 2 hours

    return new Promise((resolve, reject) => {
      const poll = async () => {
        if (shouldStopRef.current) {
          reject(new Error('Processing stopped by user'));
          return;
        }

        const elapsedMs = Date.now() - startTime;
        const elapsedSeconds = Math.floor(elapsedMs / 1000);

        try {
          const result = type === 'transcription'
            ? await checkTranscriptionStatus(correlationId)
            : await checkTranslationStatus(correlationId);

          logger.debug(2, 'BatchScreen', `${type} status check (${elapsedSeconds}s elapsed):`, result);
          setAppProcessing(true, `${type.charAt(0).toUpperCase() + type.slice(1)} in progress... (${elapsedSeconds}s elapsed)`);

          if (result.status === 'COMPLETED') {
            // Extract credits used from the completed result
            if (result.data && typeof result.data.total_price === 'number' && result.data.total_price > 0) {
              // For chained operations (translation after transcription), add to existing credits
              if (type === 'translation' && enableChaining) {
                const existingCredits = batchCreditStats.creditsPerFile.get(file.id) || 0;
                updateFileCredits(file.id, existingCredits + result.data.total_price);
              } else {
                updateFileCredits(file.id, result.data.total_price);
              }
              logger.debug(2, 'BatchScreen', `Credits used for ${type} of ${file.name}: ${result.data.total_price}`);
            }

            setAppProcessing(true, `${type.charAt(0).toUpperCase() + type.slice(1)} completed successfully!`);
            resolve(result);
          } else if (result.status === 'ERROR') {
            setAppProcessing(true, `${type.charAt(0).toUpperCase() + type.slice(1)} failed`);
            reject(new Error(result.errors?.join(', ') || `${type} failed`));
          } else if (result.status === 'TIMEOUT') {
            setAppProcessing(true, `${type.charAt(0).toUpperCase() + type.slice(1)} timed out`);
            reject(new Error(`${type} timed out`));
          } else if (elapsedMs >= timeoutMs) {
            const timeoutMinutes = Math.floor(timeoutMs / 60000);
            setAppProcessing(true, `${type.charAt(0).toUpperCase() + type.slice(1)} polling timeout`);
            reject(new Error(`${type} polling timeout after ${timeoutMinutes} minutes`));
          } else {
            // Update progress during polling - use elapsed time for more accurate progress
            const progressBase = type === 'transcription' ? 25 : 50;
            const timeProgressRatio = Math.min(elapsedMs / (5 * 60 * 1000), 1); // 5 minutes expected max
            const progressIncrement = timeProgressRatio * 30; // 30% of progress during polling
            setQueue(prev => prev.map(f =>
              f.id === file.id ? { ...f, progress: Math.min(90, progressBase + progressIncrement) } : f
            ));

            // Continue polling
            setTimeout(() => poll(), pollingInterval);
          }
        } catch (error) {
          reject(error);
        }
      };

      poll();
    });
  };

  const stopBatchProcessing = async () => {
    shouldStopRef.current = true;
    setIsProcessing(false);
    setIsPaused(false);
    setCurrentFileIndex(-1);
    processingRef.current = false;

    // Allow system sleep when batch processing is stopped
    try {
      const sleepAllowed = await window.electronAPI.allowSystemSleep();
      if (sleepAllowed) {
        logger.debug(3, 'BatchScreen', 'System sleep prevention deactivated after batch stop');
      } else {
        logger.warn('BatchScreen', 'Failed to allow system sleep after batch stop');
      }
    } catch (error) {
      logger.warn('BatchScreen', 'Error allowing system sleep after batch stop:', error);
    }
  };

  // Helper function to generate output file name using user's filename pattern
  const generateOutputFileName = async (originalFilePath: string, type: 'transcription' | 'translation', targetLanguage?: string): Promise<string> => {
    // Determine output directory
    const outputDir = batchSettings.useCustomOutputDirectory && batchSettings.outputDirectory
      ? batchSettings.outputDirectory
      : await window.electronAPI.getDirectoryName(originalFilePath);

    // Get original filename using cross-platform method
    const originalFileName = await window.electronAPI.getBaseName(originalFilePath);
    const languageCode = targetLanguage || batchSettings.targetLanguage;
    const format = batchSettings.outputFormat;

    // Find language name from API context using sync functions
    let languageName = languageCode;
    if (type === 'translation') {
      if (batchSettings.translationModel) {
        const syncLanguageName = getTranslationLanguageNameSync(batchSettings.translationModel, languageCode);
        languageName = syncLanguageName || languageCode;
      } else {
        languageName = languageCode;
      }
    } else {
      if (batchSettings.transcriptionModel) {
        const syncLanguageName = getTranscriptionLanguageNameSync(batchSettings.transcriptionModel, languageCode);
        languageName = syncLanguageName || languageCode;
      } else {
        languageName = languageCode;
      }
    }

    // Use custom filename format if available, otherwise fallback to default
    const filenamePattern = config.defaultFilenameFormat || '{filename}.{language_code}.{type}.{extension}';
    const baseName = generateFilename(
      filenamePattern,
      originalFileName,
      languageCode,
      languageName,
      type,
      format
    );

    // Create full base path for unique name generation using cross-platform path joining
    const fullBasePath = await window.electronAPI.pathJoin(outputDir, baseName);

    // Generate unique filename using IPC (this will handle adding numbers if file exists)
    const uniquePath = await window.electronAPI.generateUniqueFileName(fullBasePath, format);

    return uniquePath;
  };

  // Helper function to write file directly to determined path
  const writeFileDirectly = async (content: string, outputPath: string): Promise<string> => {
    return await window.electronAPI.writeFileDirectly(content, outputPath);
  };

  // Map output paths to their completed file snapshot so the completion summary can offer quality reports
  // even after the queue has been auto-cleared.
  const completedFileByOutput = useMemo(() => {
    const map = new Map<string, BatchFile>();
    for (const f of batchStats.completedFiles) {
      if (f.outputPath) map.set(f.outputPath, f);
    }
    return map;
  }, [batchStats.completedFiles]);

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      gap: '20px',
      position: 'relative'
    }}>
      {/* Window-wide drag overlay */}
      {isDragOverWindow && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(52, 152, 219, 0.1)',
          border: '3px dashed #3498db',
          zIndex: 999,
          pointerEvents: 'none',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center'
        }}>
          <div style={{
            backgroundColor: 'rgba(52, 152, 219, 0.9)',
            color: 'white',
            padding: '20px 40px',
            borderRadius: '10px',
            fontSize: '18px',
            fontWeight: 'bold',
            textAlign: 'center',
            boxShadow: '0 4px 20px rgba(0,0,0,0.3)'
          }}>
            <i className="fas fa-upload" style={{ marginRight: '10px', fontSize: '24px' }}></i>
            Drop files here for batch processing
          </div>
        </div>
      )}
      <h1>Batch Processing</h1>
      <p>Select multiple files to transcribe or translate:</p>

      <FileSelector 
        onFileSelect={handleSingleFileSelect} 
        onMultipleFileSelect={handleMultipleFileSelect}
        disabled={isProcessing} 
      />
      
      {/* File Queue Display - Only show when there are files */}
      {queue.length > 0 && (
        <div style={{
          border: '1px solid var(--border-color)',
          borderRadius: '4px',
          padding: '15px',
          backgroundColor: 'var(--bg-secondary)'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '15px', flexWrap: 'wrap', marginBottom: '12px' }}>
            <h3 style={{ margin: 0 }}>File Queue ({queue.length} files)</h3>
            {isDetectingLanguages && (
              <p style={{ color: 'var(--primary-color)', fontSize: '14px', fontStyle: 'italic', margin: 0 }}>
                Detecting languages sequentially... ({queue.filter(f => f.status === 'detecting').length} in progress)
              </p>
            )}
            <div style={{ flex: 1 }}></div>
            <button 
              onClick={clearQueue}
              disabled={isProcessing}
              style={{
                padding: '8px 16px',
                backgroundColor: 'var(--danger-color)',
                color: 'white',
                border: 'none',
                borderRadius: '4px',
                cursor: isProcessing ? 'not-allowed' : 'pointer'
              }}
            >
              Clear Queue
            </button>
          </div>

          {/* Queue List */}
          <div style={{
            maxHeight: '300px',
            overflowY: 'auto',
            border: '1px solid var(--border-color)',
            borderRadius: '4px',
            backgroundColor: 'var(--bg-secondary)'
          }}>
            {queue.map((file, index) => (
              <div key={file.id} style={{
                display: 'flex',
                alignItems: 'center',
                padding: '10px',
                borderBottom: index < queue.length - 1 ? '1px solid var(--border-color)' : 'none',
                backgroundColor: index === currentFileIndex && isProcessing ? 'rgba(52, 152, 219, 0.1)' : 'transparent',
              }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 'bold', wordBreak: 'break-all' }}>
                    {file.name}
                    <span style={{
                      marginLeft: '8px',
                      padding: '2px 6px',
                      borderRadius: '3px',
                      fontSize: '11px',
                      fontWeight: 'normal',
                      backgroundColor: file.type === 'transcription' ? 'rgba(52, 152, 219, 0.15)' : 'rgba(155, 89, 182, 0.15)',
                      color: file.type === 'transcription' ? 'var(--primary-color)' : '#9b59b6',
                    }}>
                      {file.type}
                    </span>
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px' }}>
                    Status: <span style={{
                      color: file.status === 'completed' ? 'var(--success-color)' :
                        file.status === 'error' ? 'var(--danger-color)' :
                        file.status === 'processing' || file.status === 'detecting' ? 'var(--primary-color)' :
                        'var(--text-secondary)',
                    }}>{file.status}</span>
                    {file.detectedLanguage && ` | Language: ${file.detectedLanguage.native || file.detectedLanguage.name}`}
                    {file.progress !== undefined && file.status === 'processing' && ` | Progress: ${file.progress}%`}
                    {file.creditsUsed !== undefined && file.creditsUsed > 0 && ` | Credits: ${file.creditsUsed}`}
                    {file.quality && (
                      <>
                        {' | '}Quality: <span style={{ color: file.quality.valid ? 'var(--success-color)' : 'var(--danger-color)', fontWeight: '600' }}>
                          {file.quality.valid ? 'Passed' : 'Failed'}
                        </span>
                        {typeof file.qualityRefund === 'number' && file.qualityRefund > 0 && (
                          <span style={{ color: '#9b59b6' }}> (refunded {file.qualityRefund})</span>
                        )}
                      </>
                    )}
                  </div>
                  
                  {file.status === 'processing' && file.progress !== undefined && (
                    <div style={{
                      marginTop: '6px',
                      height: '4px',
                      backgroundColor: 'var(--bg-primary)',
                      borderRadius: '2px',
                      overflow: 'hidden',
                    }}>
                      <div style={{
                        width: `${file.progress}%`,
                        height: '100%',
                        backgroundColor: 'var(--primary-color)',
                        transition: 'width 0.3s ease',
                      }} />
                    </div>
                  )}

                  {/* Source Language Selector for Translation Files */}
                  {file.type === 'translation' && contextTranslationInfo && batchSettings.translationModel && (
                    <div style={{ marginTop: '8px' }}>
                      <label style={{ fontSize: '11px', color: 'var(--text-secondary)', display: 'block', marginBottom: '4px' }}>
                        Source Language:
                      </label>
                      <select
                        value={file.selectedSourceLanguage || ''}
                        onChange={(e) => handleSourceLanguageChange(file.id, e.target.value)}
                        disabled={isProcessing}
                        style={{
                          fontSize: '11px',
                          padding: '2px 4px',
                          border: '1px solid var(--border-color)',
                          borderRadius: '3px',
                          backgroundColor: 'var(--bg-primary)',
                          maxWidth: '200px'
                        }}
                      >
                        {!file.selectedSourceLanguage && <option value="">{file.detectedLanguage ? 'Select variant...' : 'Select language...'}</option>}
                        {(() => {
                          const apiLanguages = contextTranslationInfo?.languages[batchSettings.translationModel] || [];
                          const matching = getMatchingSourceLanguages(file.detectedLanguage?.ISO_639_1 || null, apiLanguages);
                          return matching.map(lang => (
                            <option key={lang.language_code} value={lang.language_code}>
                              {lang.language_name}
                            </option>
                          ));
                        })()}
                      </select>
                    </div>
                  )}
                  
                  {/* Source Language Selector for Transcription Files */}
                  {file.type === 'transcription' && contextTranscriptionInfo && batchSettings.transcriptionModel && (
                    <div style={{ marginTop: '8px' }}>
                      <label style={{ fontSize: '11px', color: 'var(--text-secondary)', display: 'block', marginBottom: '4px' }}>
                        Source Language:
                      </label>
                      <select
                        value={file.selectedSourceLanguage || ''}
                        onChange={(e) => handleSourceLanguageChange(file.id, e.target.value)}
                        disabled={isProcessing}
                        style={{
                          fontSize: '11px',
                          padding: '2px 4px',
                          border: '1px solid var(--border-color)',
                          borderRadius: '3px',
                          backgroundColor: 'var(--bg-primary)',
                          maxWidth: '200px'
                        }}
                      >
                        {!file.selectedSourceLanguage && <option value="">{file.detectedLanguage ? 'Select variant...' : 'Select language...'}</option>}
                        {(() => {
                          const langs = contextTranscriptionInfo?.languages;
                          const apiLanguages = (langs && !Array.isArray(langs) ? langs[batchSettings.transcriptionModel] : undefined) || [];
                          const matching = getMatchingSourceLanguages(file.detectedLanguage?.ISO_639_1 || null, apiLanguages);
                          return matching.map(lang => (
                            <option key={lang.language_code} value={lang.language_code}>
                              {lang.language_name}
                            </option>
                          ));
                        })()}
                      </select>
                    </div>
                  )}
                  
                  {file.status === 'completed' && (file.quality || file.readability) && (
                    <button
                      onClick={() => handleShowQualityReport(file)}
                      title="View quality report"
                      style={{
                        marginTop: '6px', padding: '4px 10px', fontSize: '11px',
                        backgroundColor: 'transparent',
                        color: file.quality ? (file.quality.valid ? 'var(--success-color)' : 'var(--danger-color)') : 'var(--primary-color)',
                        border: `1px solid ${file.quality ? (file.quality.valid ? 'var(--success-color)' : 'var(--danger-color)') : 'var(--primary-color)'}`,
                        borderRadius: '3px', cursor: 'pointer',
                      }}
                    >
                      <i className={file.quality ? (file.quality.valid ? 'fas fa-check-circle' : 'fas fa-times-circle') : 'fas fa-eye'} style={{ marginRight: '4px' }}></i>
                      Quality Report
                    </button>
                  )}

                  {file.status === 'completed' && file.outputPath && (
                    <button
                      onClick={() => { if (file.outputPath) handleDownloadFile(file.outputPath); }}
                      title="Download subtitle file"
                      style={{
                        marginTop: '6px', padding: '4px 10px', fontSize: '11px',
                        backgroundColor: 'var(--success-color)', color: 'white',
                        border: 'none', borderRadius: '3px', cursor: 'pointer',
                      }}
                    >
                      <i className="fas fa-download" style={{ marginRight: '4px' }}></i>
                      Download {file.outputPath.split(/[\\/]/).pop()}
                    </button>
                  )}

                  {file.error && <div style={{ fontSize: '12px', color: 'var(--danger-color)', marginTop: '4px' }}>Error: {file.error}</div>}
                </div>
                
                {!isProcessing && (
                  <div style={{ display: 'flex', gap: '5px', marginLeft: '10px' }}>
                    <button onClick={() => moveFileUp(index)} disabled={index === 0} title="Move Up"
                      style={{ padding: '4px 8px', border: '1px solid var(--border-color)', borderRadius: '3px', backgroundColor: 'var(--bg-primary)', color: 'var(--text-primary)', cursor: index === 0 ? 'not-allowed' : 'pointer' }}>
                      <i className="fas fa-arrow-up"></i>
                    </button>
                    <button onClick={() => moveFileDown(index)} disabled={index === queue.length - 1} title="Move Down"
                      style={{ padding: '4px 8px', border: '1px solid var(--border-color)', borderRadius: '3px', backgroundColor: 'var(--bg-primary)', color: 'var(--text-primary)', cursor: index === queue.length - 1 ? 'not-allowed' : 'pointer' }}>
                      <i className="fas fa-arrow-down"></i>
                    </button>
                    <button onClick={() => removeFromQueue(file.id)} title="Remove"
                      style={{ padding: '4px 8px', border: '1px solid var(--danger-color)', borderRadius: '3px', backgroundColor: 'transparent', color: 'var(--danger-color)', cursor: 'pointer' }}>
                      <i className="fas fa-times"></i>
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Welcome message when no files are selected */}
      {queue.length === 0 && (
        <div
          style={{
            textAlign: 'center',
            padding: '60px 20px',
            backgroundColor: 'var(--bg-secondary)',
            borderRadius: '12px',
            border: '2px dashed var(--border-color)'
          }}
        >
          <div style={{ fontSize: '48px', marginBottom: '20px' }}>
            <i className="fas fa-layer-group" style={{ color: 'var(--text-muted)' }}></i>
          </div>
          <div style={{ fontSize: '28px', color: 'var(--text-muted)', marginBottom: '15px', fontWeight: '500' }}>
            Batch Processing Power
          </div>
          <div style={{ fontSize: '16px', color: 'var(--text-secondary)', marginBottom: '25px', lineHeight: '1.5' }}>
            Process multiple files automatically with advanced workflow control
          </div>
          <div style={{ fontSize: '14px', color: 'var(--text-muted)', marginBottom: '20px' }}>
            <div style={{ marginBottom: '8px' }}><strong>Bulk Transcription:</strong> Convert multiple audio/video files to text</div>
            <div style={{ marginBottom: '8px' }}><strong>Bulk Translation:</strong> Translate multiple subtitle files</div>
            <div><strong>Smart Chaining:</strong> Auto-transcribe then translate in sequence</div>
          </div>
          <div style={{
            fontSize: '13px', color: 'var(--text-muted)', fontStyle: 'italic',
            borderTop: '1px solid var(--border-color)', paddingTop: '20px', marginTop: '20px',
          }}>
            Use the file selector above or drag & drop multiple files to get started
          </div>
        </div>
      )}

      {/* Settings Panel */}
      <div
        className="options-container batch-settings-panel"
        style={{
          opacity: queue.length > 0 ? 1 : 0,
          transform: queue.length > 0 ? 'translateY(0)' : 'translateY(-10px)',
          transition: 'opacity 0.3s ease-in-out, transform 0.3s ease-in-out',
          pointerEvents: queue.length > 0 ? 'auto' : 'none',
          visibility: queue.length > 0 ? 'visible' : 'hidden'
        }}
      >
        {/* Workflow Selection - Only shown when audio/video files present */}
        {uiState.chainingEnabled && (
          <div style={{ width: '100%', gridColumn: '1 / -1', paddingBottom: '16px', marginBottom: '4px', borderBottom: '1px solid var(--border-color)' }}>
            <h4 style={{ margin: '0 0 8px 0' }}><i className="fas fa-route"></i> Processing Workflow</h4>

            {/* Radio Button Selection */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px', marginBottom: '12px' }}>
              <label style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: '10px',
                padding: '12px',
                border: `2px solid ${batchSettings.workflowMode === 'transcribe-only' ? 'var(--primary-color)' : 'var(--border-color)'}`,
                borderRadius: '8px',
                cursor: isProcessing ? 'not-allowed' : 'pointer',
                backgroundColor: batchSettings.workflowMode === 'transcribe-only' ? 'rgba(52, 152, 219, 0.1)' : 'transparent',
                transition: 'all 0.2s ease'
              }}>
                <input
                  type="radio"
                  name="workflowMode"
                  value="transcribe-only"
                  checked={batchSettings.workflowMode === 'transcribe-only'}
                  onChange={(e) => setBatchSettings(prev => ({ ...prev, workflowMode: e.target.value as WorkflowMode }))}
                  disabled={isProcessing}
                  style={{ marginTop: '3px' }}
                />
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600, marginBottom: '4px' }}>
                    <i className="fas fa-file-audio"></i> Transcribe only
                  </div>
                  <div style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                    Produces subtitles in original language
                  </div>
                </div>
              </label>

              <label style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: '10px',
                padding: '12px',
                border: `2px solid ${batchSettings.workflowMode === 'transcribe-and-translate' ? 'var(--primary-color)' : 'var(--border-color)'}`,
                borderRadius: '8px',
                cursor: isProcessing ? 'not-allowed' : 'pointer',
                backgroundColor: batchSettings.workflowMode === 'transcribe-and-translate' ? 'rgba(52, 152, 219, 0.1)' : 'transparent',
                transition: 'all 0.2s ease'
              }}>
                <input
                  type="radio"
                  name="workflowMode"
                  value="transcribe-and-translate"
                  checked={batchSettings.workflowMode === 'transcribe-and-translate'}
                  onChange={(e) => setBatchSettings(prev => ({ ...prev, workflowMode: e.target.value as WorkflowMode }))}
                  disabled={isProcessing}
                  style={{ marginTop: '3px' }}
                />
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600, marginBottom: '4px' }}>
                    <i className="fas fa-language"></i> Auto-translate after transcription
                  </div>
                  <div style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                    Produces subtitles in target language (2-step process)
                  </div>
                </div>
              </label>
            </div>

            {/* Workflow Diagram - Shows for both modes */}
            <div style={{
              padding: '10px 15px',
              backgroundColor: 'var(--bg-primary)',
              borderRadius: '8px'
            }}>
              <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-around',
                gap: '10px',
                flexWrap: 'wrap'
              }}>
                <div style={{ textAlign: 'center', flex: '0 0 auto' }}>
                  <div style={{ fontSize: '24px', marginBottom: '5px' }}>
                    <i className="fas fa-film"></i>
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>Audio/Video</div>
                </div>
                <i className="fas fa-arrow-right" style={{ color: 'var(--primary-color)' }}></i>
                <div style={{ textAlign: 'center', flex: '0 0 auto' }}>
                  <div style={{ fontSize: '24px', marginBottom: '5px' }}>
                    <i className="fas fa-microphone"></i>
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>Transcribe</div>
                </div>
                {enableChaining && (
                  <>
                    <i className="fas fa-arrow-right" style={{ color: 'var(--primary-color)' }}></i>
                    <div style={{ textAlign: 'center', flex: '0 0 auto' }}>
                      <div style={{ fontSize: '24px', marginBottom: '5px' }}>
                        <i className="fas fa-language"></i>
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>Translate</div>
                    </div>
                  </>
                )}
                <i className="fas fa-arrow-right" style={{ color: 'var(--primary-color)' }}></i>
                <div style={{ textAlign: 'center', flex: '0 0 auto' }}>
                  <div style={{ fontSize: '24px', marginBottom: '5px' }}>
                    <i className="fas fa-file-alt"></i>
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>Output {batchSettings.outputFormat.toUpperCase()}</div>
                </div>
              </div>
              <div style={{
                marginTop: '8px',
                paddingTop: '8px',
                borderTop: '1px solid var(--border-color)',
                fontSize: '12px',
                color: 'var(--text-secondary)',
                textAlign: 'center'
              }}>
                {enableChaining ? (
                  <><i className="fas fa-info-circle"></i> Two-step processing uses credits for both operations</>
                ) : (
                  <><i className="fas fa-info-circle"></i> Single-step processing: converts speech to text in original language</>
                )}
              </div>
            </div>
          </div>
        )}

        <div className="form-group" style={{ opacity: uiState.transcriptionEnabled ? 1 : 0.5 }}>
          <label>Transcription Model:</label>
          <select
            value={batchSettings.transcriptionModel}
            onChange={(e) => handleTranscriptionModelChange(e.target.value)}
            disabled={isProcessing || !uiState.transcriptionEnabled}
            style={{ width: '100%' }}
          >
            {!contextTranscriptionInfo?.apis?.length ? (
              <option value="">Loading models...</option>
            ) : (
              contextTranscriptionInfo?.apis.map(api => (
                <option key={api} value={api}>{api}</option>
              ))
            )}
          </select>
          {!uiState.transcriptionEnabled && (
            <p style={{
              fontSize: '12px',
              color: 'var(--text-secondary)',
              fontStyle: 'italic',
              margin: '6px 0 0 0'
            }}>
              No audio/video files in queue
            </p>
          )}
        </div>

        <div className="form-group" style={{ opacity: uiState.translationEnabled ? 1 : 0.5 }}>
          <label>Translation Model:</label>
          <select
            value={batchSettings.translationModel}
            onChange={(e) => handleTranslationModelChange(e.target.value)}
            disabled={isProcessing || !uiState.translationEnabled}
            style={{ width: '100%' }}
          >
            {!contextTranslationInfo?.apis?.length ? (
              <option value="">Loading models...</option>
            ) : (
              contextTranslationInfo?.apis.map(api => (
                <option key={api} value={api}>{api}</option>
              ))
            )}
          </select>
          {!uiState.translationEnabled && (
            <p style={{
              fontSize: '12px',
              color: 'var(--text-secondary)',
              fontStyle: 'italic',
              margin: '6px 0 0 0'
            }}>
              Select "Auto-translate" workflow or add subtitle files to queue
            </p>
          )}
        </div>

        <div className="form-group" style={{ opacity: uiState.translationEnabled ? 1 : 0.5 }}>
          <label>Target Language:</label>
          <select
            value={batchSettings.targetLanguage}
            onChange={(e) => setBatchSettings(prev => ({ ...prev, targetLanguage: e.target.value }))}
            disabled={isProcessing || !uiState.translationEnabled}
            style={{ width: '100%' }}
          >
            {isLoadingLanguages ? (
              <option value="">Loading languages...</option>
            ) : (
              availableTranslationLanguages
                .filter((lang, index, arr) => arr.findIndex(l => l.language_code === lang.language_code) === index)
                .map(lang => (
                  <option key={lang.language_code} value={lang.language_code}>{lang.language_name} ({lang.language_code})</option>
                ))
            )}
          </select>
        </div>

        <div className="form-group">
          <label>Output Format:</label>
          <select
            value={batchSettings.outputFormat}
            onChange={(e) => setBatchSettings(prev => ({ ...prev, outputFormat: e.target.value }))}
            disabled={isProcessing}
            style={{ width: '100%' }}
          >
            {fileFormatsConfig.subtitle.map(format => (
              <option key={format} value={format}>{format.toUpperCase()}</option>
            ))}
          </select>
        </div>
        <div className="form-group" style={{ gridColumn: '1 / -1' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 24px', alignItems: 'center' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '0', cursor: isProcessing ? 'not-allowed' : 'pointer', whiteSpace: 'nowrap' }}>
              <input
                type="checkbox"
                checked={batchSettings.abortOnError}
                onChange={(e) => setBatchSettings(prev => ({ ...prev, abortOnError: e.target.checked }))}
                disabled={isProcessing}
              />
              Abort batch processing on first error
            </label>
            <label style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              opacity: enableChaining ? 1 : 0.5,
              marginBottom: '0',
              cursor: (isProcessing || !enableChaining) ? 'not-allowed' : 'pointer',
              whiteSpace: 'nowrap'
            }}>
              <input
                type="checkbox"
                checked={batchSettings.keepIntermediateFiles}
                onChange={(e) => setBatchSettings(prev => ({ ...prev, keepIntermediateFiles: e.target.checked }))}
                disabled={isProcessing || !enableChaining}
              />
              Keep original transcription files when auto-translating
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '0', cursor: isProcessing ? 'not-allowed' : 'pointer', whiteSpace: 'nowrap' }}>
              <input
                type="checkbox"
                checked={batchSettings.useCustomOutputDirectory}
                onChange={(e) => setBatchSettings(prev => ({
                  ...prev,
                  useCustomOutputDirectory: e.target.checked,
                  outputDirectory: e.target.checked ? prev.outputDirectory : ''
                }))}
                disabled={isProcessing}
              />
              Use custom output directory
            </label>
          </div>
          {batchSettings.useCustomOutputDirectory ? (
            <div style={{ display: 'flex', gap: '5px', marginTop: '8px' }}>
              <input
                type="text"
                value={batchSettings.outputDirectory}
                onChange={(e) => setBatchSettings(prev => ({ ...prev, outputDirectory: e.target.value }))}
                disabled={isProcessing}
                placeholder="Select output directory"
                style={{
                  flex: 1,
                  padding: '5px',
                  backgroundColor: 'var(--input-bg)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--input-border)',
                  borderRadius: '4px'
                }}
              />
              <button
                onClick={async () => {
                  try {
                    const directory = await window.electronAPI.selectDirectory();
                    if (directory) {
                      setBatchSettings(prev => ({ ...prev, outputDirectory: directory }));
                    }
                  } catch (error) {
                    logger.error('BatchScreen', 'Directory selection failed:', error);
                  }
                }}
                disabled={isProcessing}
                style={{
                  padding: '5px 10px',
                  backgroundColor: 'var(--button-bg)',
                  color: 'var(--button-text)',
                  border: 'none',
                  borderRadius: '4px',
                  cursor: isProcessing ? 'not-allowed' : 'pointer'
                }}
              >
                Browse
              </button>
            </div>
          ) : (
            <div style={{
              fontSize: '12px',
              color: 'var(--text-secondary)',
              fontStyle: 'italic',
              marginTop: '6px'
            }}>
              Files will be saved in the same directory as source files
            </div>
          )}
        </div>
      </div>

      {/* Processing Controls */}
      <div 
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          padding: '20px',
          backgroundColor: 'var(--bg-secondary)',
          borderRadius: '8px',
          border: '1px solid var(--border-color)',
          opacity: queue.length > 0 ? 1 : 0,
          transform: queue.length > 0 ? 'translateY(0)' : 'translateY(-10px)',
          transition: 'opacity 0.3s ease-in-out, transform 0.3s ease-in-out',
          pointerEvents: queue.length > 0 ? 'auto' : 'none',
          visibility: queue.length > 0 ? 'visible' : 'hidden'
        }}
      >
        <div>
          <div style={{ fontSize: '18px', fontWeight: 'bold', marginBottom: '5px' }}>
            Overall Progress: {overallProgress}%
            {batchCreditStats.totalCreditsUsed > 0 && (
              <span style={{ marginLeft: '20px', fontSize: '16px', color: 'var(--primary-color)' }}>
                Credits Used: {batchCreditStats.totalCreditsUsed}
              </span>
            )}
          </div>
          <div style={{ fontSize: '14px', color: 'var(--text-secondary)' }}>
            {isProcessing ? (
              currentFileIndex >= 0 ?
                `Processing: ${queue[currentFileIndex]?.name} (${currentFileIndex + 1}/${queue.length})` :
                'Starting batch processing...'
            ) : (
              `Ready to process ${queue.length} files`
            )}
          </div>
          {!isProcessing && estimatedCost !== null && (
            <div style={{ fontSize: '14px', marginTop: '4px', fontWeight: '500' }}>
              <span style={{ color: estimatedCost === 0 ? 'var(--success-color)' : 'var(--text-primary)' }}>
                Est. total cost: {estimatedCost === 0 ? 'Free' : `~${estimatedCost.toFixed(1)} credits`}
              </span>
              {batchSettings.workflowMode === 'transcribe-and-translate' && (
                <span style={{ color: 'var(--text-muted)', marginLeft: '8px', fontSize: '12px' }}>
                  (includes estimated translation)
                </span>
              )}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', gap: '10px' }}>
          {/* Manual Language Detection Button - only show when auto-detection is disabled for audio/video files */}
          {!(config.autoLanguageDetection ?? false) && !isProcessing && queue.length > 0 &&
           queue.some(file => isAudioVideoFile(file.name) && !file.detectedLanguage) && (
            <button
              onClick={() => processLanguageDetectionQueue(undefined, true)}
              disabled={isDetectingLanguages || !isAuthenticated || !isFullyOnline()}
              style={{
                padding: '10px 20px',
                backgroundColor: isDetectingLanguages ? 'var(--text-muted)' : '#17a2b8',
                color: 'white',
                border: 'none',
                borderRadius: '4px',
                cursor: (isDetectingLanguages || !isAuthenticated || !isFullyOnline()) ? 'not-allowed' : 'pointer',
                fontSize: '16px',
                minWidth: '160px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px'
              }}
            >
              {isDetectingLanguages ? (
                <><i className="fas fa-spinner fa-spin"></i> Detecting...</>
              ) : (
                'Detect Languages'
              )}
            </button>
          )}

          <button
            onClick={!isProcessing ? startBatchProcessing : stopBatchProcessing}
            disabled={!isProcessing && (queue.length === 0 || !isFullyOnline() || (!batchSettings.transcriptionModel && !batchSettings.translationModel))}
            style={{
              padding: '10px 20px',
              backgroundColor: isProcessing ? 'var(--danger-color)' : 'var(--success-color)',
              color: 'white',
              border: 'none',
              borderRadius: '4px',
              cursor: (!isProcessing && (queue.length === 0 || !isFullyOnline() || (!batchSettings.transcriptionModel && !batchSettings.translationModel))) ? 'not-allowed' : 'pointer',
              fontSize: '16px',
              minWidth: '180px'
            }}
          >
            {isProcessing ? 'Stop Batch Processing' : 'Start Batch Processing'}
          </button>
        </div>
      </div>

      {/* Progress Bar */}
      {isProcessing && (
        <div style={{
          width: '100%',
          height: '10px',
          backgroundColor: 'var(--bg-secondary)',
          borderRadius: '5px',
          overflow: 'hidden',
          border: '1px solid var(--border-color)'
        }}>
          <div
            style={{
              width: `${overallProgress}%`,
              height: '100%',
              backgroundColor: 'var(--primary-color)',
              transition: 'width 0.3s ease'
            }}
          />
        </div>
      )}

      {/* Language Selection Validation Modal */}
      {showLanguageValidationModal && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: 'rgba(0, 0, 0, 0.5)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
          }}
          onClick={() => setShowLanguageValidationModal(false)}
        >
          <div
            style={{
              backgroundColor: 'var(--bg-secondary)',
              borderRadius: '8px',
              padding: '24px',
              maxWidth: '600px',
              width: '90%',
              maxHeight: '80vh',
              overflow: 'auto',
              boxShadow: '0 4px 20px rgba(0, 0, 0, 0.15)',
              border: '1px solid var(--border-color)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3 style={{
              margin: '0 0 16px 0',
              color: 'var(--text-primary)',
              fontSize: '18px',
              fontWeight: '600'
            }}>
              Source Language Selection Required
            </h3>

            <p style={{
              margin: '0 0 20px 0',
              color: 'var(--text-secondary)',
              fontSize: '14px',
              lineHeight: '1.5'
            }}>
              The following audio/video files need a source language selected before batch processing can start.
              Please select the source language for each file using the dropdown menus in the file list.
            </p>

            <div style={{
              maxHeight: '300px',
              overflow: 'auto',
              border: '1px solid var(--border-color)',
              borderRadius: '4px',
              padding: '12px',
              backgroundColor: 'var(--bg-primary)',
              marginBottom: '20px'
            }}>
              {(() => {
                const validation = validateLanguageSelection();
                return validation.missingLanguageFiles.map(file => (
                  <div
                    key={file.id}
                    style={{
                      padding: '8px 12px',
                      margin: '4px 0',
                      backgroundColor: 'var(--bg-secondary)',
                      border: '1px solid var(--danger-color)',
                      borderRadius: '4px',
                      fontSize: '14px'
                    }}
                  >
                    <div style={{ fontWeight: '500', color: 'var(--text-primary)' }}>
                      {file.name}
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '2px' }}>
                      Type: {file.type}
                      {file.detectedLanguage && ` | Detected: ${file.detectedLanguage.native || file.detectedLanguage.name}`}
                    </div>
                  </div>
                ));
              })()}
            </div>

            <div style={{
              display: 'flex',
              justifyContent: 'flex-end',
              gap: '12px'
            }}>
              <button
                onClick={() => setShowLanguageValidationModal(false)}
                className="btn-primary"
                style={{ padding: '10px 20px', fontSize: '14px', fontWeight: '500' }}
              >
                OK, I'll Select Languages
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Batch Completion Summary Popup */}
      {showCompletionSummary && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.5)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000
        }}>
          <div style={{
            backgroundColor: 'var(--bg-secondary)',
            borderRadius: '8px',
            padding: '24px',
            maxWidth: '600px',
            maxHeight: '80vh',
            overflow: 'auto',
            boxShadow: '0 4px 12px var(--shadow-color)'
          }}>
            <h2 style={{
              margin: '0 0 20px 0',
              color: 'var(--text-primary)',
              display: 'flex',
              alignItems: 'center',
              gap: '8px'
            }}>
              <i className="fas fa-trophy" style={{ fontSize: '24px', color: '#FFD700' }}></i>
              Batch Processing Complete
            </h2>
            
            {/* Summary Stats */}
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(2, 1fr)',
              gap: '16px',
              marginBottom: '20px',
              padding: '16px',
              backgroundColor: 'var(--bg-primary)',
              borderRadius: '6px'
            }}>
              <div>
                <div style={{ fontSize: '24px', fontWeight: 'bold', color: 'var(--success-color)' }}>
                  {batchStats.successfulFiles}
                </div>
                <div style={{ fontSize: '14px', color: 'var(--text-secondary)' }}>Files Processed</div>
              </div>
              <div>
                <div style={{ fontSize: '24px', fontWeight: 'bold', color: 'var(--primary-color)' }}>
                  {batchCreditStats.totalCreditsUsed}
                </div>
                <div style={{ fontSize: '14px', color: 'var(--text-secondary)' }}>Credits Used</div>
              </div>
              <div>
                <div style={{ fontSize: '24px', fontWeight: 'bold', color: '#ff6b35' }}>
                  {batchStats.startTime && batchStats.endTime ? 
                    Math.round((batchStats.endTime.getTime() - batchStats.startTime.getTime()) / 1000) : 0
                  }s
                </div>
                <div style={{ fontSize: '14px', color: 'var(--text-secondary)' }}>Duration</div>
              </div>
              <div>
                <div style={{ fontSize: '24px', fontWeight: 'bold', color: 'var(--success-color)' }}>
                  {batchStats.outputFiles.length}
                </div>
                <div style={{ fontSize: '14px', color: 'var(--text-secondary)' }}>Output Files</div>
              </div>
            </div>

            {/* Credits Refunded Banner */}
            {(() => {
              const totalRefunded = queue.reduce((sum, f) => sum + (f.qualityRefund || 0), 0);
              return totalRefunded > 0 && (
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '10px 14px',
                  marginBottom: '20px',
                  backgroundColor: 'rgba(155, 89, 182, 0.1)',
                  border: '1px solid rgba(155, 89, 182, 0.3)',
                  borderRadius: '6px',
                  color: '#9b59b6',
                  fontSize: '13px',
                  fontWeight: '500'
                }}>
                  <i className="fas fa-coins"></i>
                  {totalRefunded} credits refunded for failed quality checks
                </div>
              );
            })()}

            {/* Output Files List */}
            {batchStats.outputFiles.length > 0 && (
              <div style={{ marginBottom: '20px' }}>
                <h3 style={{
                  margin: '0 0 12px 0',
                  fontSize: '16px',
                  color: 'var(--text-primary)'
                }}>
                  Output Files:
                </h3>
                <div style={{
                  maxHeight: '200px',
                  overflow: 'auto',
                  border: '1px solid var(--border-color)',
                  borderRadius: '4px',
                  backgroundColor: 'var(--bg-primary)'
                }}>
                  {batchStats.outputFiles.map((filePath, index) => (
                    <div
                      key={index}
                      style={{
                        padding: '8px 12px',
                        borderBottom: index < batchStats.outputFiles.length - 1 ? '1px solid var(--border-color)' : 'none',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                      }}
                    >
                      <span
                        style={{
                          fontSize: '13px',
                          fontFamily: 'monospace',
                          color: 'var(--text-primary)',
                          wordBreak: 'break-all',
                          flex: 1,
                          minWidth: 0,
                          cursor: 'pointer',
                        }}
                        onClick={() => {
                          // Copy to clipboard
                          navigator.clipboard.writeText(filePath);
                        }}
                        title="Click to copy path"
                      >
                        {filePath}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                        {/* Quality Report Button */}
                        {(() => {
                          const qualityFile = completedFileByOutput.get(filePath);
                          if (!qualityFile || !(qualityFile.quality || qualityFile.readability)) return null;
                          return (
                            <div
                              onClick={() => handleShowQualityReport(qualityFile)}
                              title="View quality report"
                              style={{
                                background: 'transparent',
                                border: 'none',
                                color: qualityFile.quality ? (qualityFile.quality.valid ? 'var(--success-color)' : 'var(--danger-color)') : 'var(--primary-color)',
                                cursor: 'pointer',
                                padding: '6px',
                                borderRadius: '4px',
                                fontSize: '13px',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                width: '28px',
                                height: '28px',
                                transition: 'all 0.2s ease',
                              }}
                            >
                              <i className={qualityFile.quality ? (qualityFile.quality.valid ? 'fas fa-check-circle' : 'fas fa-times-circle') : 'fas fa-eye'}></i>
                            </div>
                          );
                        })()}
                        {/* Preview Button */}
                        <div
                          onClick={() => handlePreviewFile(filePath)}
                          title="Preview subtitle"
                          style={{
                            background: 'transparent',
                            border: 'none',
                            color: 'var(--text-secondary)',
                            cursor: 'pointer',
                            padding: '6px',
                            borderRadius: '4px',
                            fontSize: '13px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            width: '28px',
                            height: '28px',
                            transition: 'all 0.2s ease',
                          }}
                          onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--primary-color)'; }}
                          onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-secondary)'; }}
                        >
                          <i className="fas fa-eye"></i>
                        </div>
                        {/* Download Button */}
                        <div
                          onClick={() => handleDownloadFile(filePath)}
                          title="Save a copy"
                          style={{
                            background: 'transparent',
                            border: 'none',
                            color: 'var(--primary-color)',
                            cursor: 'pointer',
                            padding: '6px',
                            borderRadius: '4px',
                            fontSize: '13px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            width: '28px',
                            height: '28px',
                            transition: 'all 0.2s ease',
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.background = 'rgba(52, 73, 94, 0.7)';
                            const icon = e.currentTarget.querySelector('i');
                            if (icon) {
                              icon.style.transform = 'scale(1.3)';
                              const isDarkMode = document.documentElement.classList.contains('dark-mode');
                              icon.style.textShadow = isDarkMode
                                ? '0 0 8px rgba(255, 255, 0, 0.6)'
                                : '0 0 8px rgba(0, 150, 255, 0.8)';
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
                        >
                          <i className="fas fa-download"></i>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
                <div style={{ 
                  fontSize: '12px', 
                  color: 'var(--text-secondary)', 
                  marginTop: '8px',
                  fontStyle: 'italic'
                }}>
                  <i className="fas fa-lightbulb" style={{marginRight: '6px', color: '#ffc107'}}></i>Click any file path to copy it to clipboard
                </div>
              </div>
            )}

            {/* Close Button */}
            <div style={{ textAlign: 'center' }}>
              <button
                onClick={() => setShowCompletionSummary(false)}
                className="btn-primary"
                style={{ padding: '12px 24px' }}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Subtitle Preview Modal (rendered above the completion summary via portal) */}
      <SubtitlePreviewModal
        isOpen={previewContent !== null}
        onClose={handlePreviewClose}
        content={previewContent || ''}
        fileName={previewFileName}
        onDownload={handlePreviewDownload}
      />

      {/* Quality Report Modal */}
      <QualityReportModal
        isOpen={qualityReportFile !== null}
        onClose={handleQualityReportClose}
        quality={qualityReportFile?.quality}
        readability={qualityReportFile?.readability}
        qualityRefund={qualityReportFile?.qualityRefund}
        fileName={qualityReportFile?.outputPath ? qualityReportFile.outputPath.split(/[\\/]/).pop() : qualityReportFile?.name}
      />
    </div>
  );
};

export default BatchScreen;