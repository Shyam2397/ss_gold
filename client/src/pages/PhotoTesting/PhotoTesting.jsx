import { useCallback, useEffect, useMemo, useRef, useState, Suspense, lazy } from 'react';
import { usePhotoTestingState } from './hooks/usePhotoTestingState';
import { useCompanyDetails } from '../../context/CompanyDetailsContext';
import { resolvePrintCompany } from '../../lib/companyBranding';
import { useTokenSearch } from './hooks/useTokenSearch';
import { useProgressiveLoading } from './hooks/useComponentLoader';
import {
  createLazyComponent,
  componentDefinitions,
  analyzeBundleSize,
  preloadCriticalComponents,
  loadUtility
} from './utils/componentLoader';
import { withEnhancedLazyLoading } from './components/LazyLoadWrapper';
import { createDefaultArrows } from './components/PhotoArrows';
import { useJewelleryMagnifier } from './components/JewelleryMagnifier/useJewelleryMagnifier';
import PVCCardDialog from './components/PVC/PVCCardDialog';

// Reuse the Photo Studio editor (lazily) so its worker/engine chunks only load
// when the user actually opens the editor.
const LazyPhotoStudioEditor = lazy(() => import('../PhotoStudio/PhotoStudio'));

// Create lazy components with enhanced loading and webpack chunk names
const LazyPhotoTestingLayout = createLazyComponent(
  componentDefinitions.PhotoTestingLayout.loader,
  componentDefinitions.PhotoTestingLayout.chunkName,
  componentDefinitions.PhotoTestingLayout.options
);

const LazyTestResultForm = createLazyComponent(
  componentDefinitions.TestResultForm.loader,
  componentDefinitions.TestResultForm.chunkName,
  componentDefinitions.TestResultForm.options
);

const LazyTokenSearchForm = createLazyComponent(
  componentDefinitions.TokenSearchForm.loader,
  componentDefinitions.TokenSearchForm.chunkName,
  componentDefinitions.TokenSearchForm.options
);

const LazyHeader = createLazyComponent(
  componentDefinitions.Header.loader,
  componentDefinitions.Header.chunkName,
  componentDefinitions.Header.options
);

const LazyGridOverlay = createLazyComponent(
  componentDefinitions.GridOverlay.loader,
  componentDefinitions.GridOverlay.chunkName,
  componentDefinitions.GridOverlay.options
);

// Enhanced wrapper components with intelligent fallbacks
const PhotoTestingLayoutWithFallback = withEnhancedLazyLoading(LazyPhotoTestingLayout, {
  componentName: 'PhotoTesting Layout',
  fallbackType: 'layout',
  showProgress: true,
  enableSkeleton: true
});

const TestResultFormWithFallback = withEnhancedLazyLoading(LazyTestResultForm, {
  componentName: 'Test Result Form',
  fallbackType: 'form',
  enableSkeleton: true
});

const TokenSearchFormWithFallback = withEnhancedLazyLoading(LazyTokenSearchForm, {
  componentName: 'Token Search Form',
  fallbackType: 'form',
  enableSkeleton: true
});

const HeaderWithFallback = withEnhancedLazyLoading(LazyHeader, {
  componentName: 'Header',
  fallbackType: 'header',
  enableSkeleton: true
});

const GridOverlayWithFallback = withEnhancedLazyLoading(LazyGridOverlay, {
  componentName: 'Grid Overlay',
  fallbackType: 'default',
  enableSkeleton: false
});

// Enhanced loading fallback with progress
const LoadingFallback = ({ progress }) => (
  <div className="flex flex-col items-center justify-center h-64">
    <div className="relative">
      <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-amber-500"></div>
      {progress > 0 && (
        <div className="absolute inset-0 flex items-center justify-center">
          <span className="text-xs font-semibold text-amber-600">
            {progress}%
          </span>
        </div>
      )}
    </div>
    <div className="mt-3 text-sm text-gray-600">
      Loading PhotoTesting Module...
    </div>
  </div>
);


// Photo zoom limits (scale of the printed/preview image area)
const MIN_PHOTO_SCALE = 0.2;
const MAX_PHOTO_SCALE = 4;
const PHOTO_SCALE_STEP = 0.1;

const PhotoTesting = () => {
  const [state, dispatch] = usePhotoTestingState();
  const { tokenNo, formData } = state;
  const { companyDetails } = useCompanyDetails();
  const printCompany = useMemo(() => resolvePrintCompany(companyDetails), [companyDetails]);
  const [photoScale, setPhotoScale] = useState(1);
  const [editorOpen, setEditorOpen] = useState(false);
  const [pvcOpen, setPvcOpen] = useState(false);
  const [arrows, setArrows] = useState([]);
  // Original upload kept as the base so Studio re-edits stay non-destructive,
  // plus the adjustment tree from the last Apply so sliders are restored on
  // reopen while the card still shows the flattened result.
  const [originalPhotoUrl, setOriginalPhotoUrl] = useState(null);
  const [studioAdjustments, setStudioAdjustments] = useState(null);
  // Owned here (not in the layout) so the print action can read the selected
  // spot, zoom and preview scale. The layout renders this same state.
  const magnifier = useJewelleryMagnifier(formData.photoUrl);

  const { handleTokenSearch, resetForm } = useTokenSearch(dispatch);

  // The token-no input is the operator's primary control, so a single ref is
  // shared by the navigation (auto-focus on entry), reset, add and print actions.
  const tokenInputRef = useRef(null);
  const hasAutoFocusedTokenRef = useRef(false);
  const pageContainerRef = useRef(null);

  const focusTokenInput = useCallback(() => {
    requestAnimationFrame(() => {
      const node = tokenInputRef.current;
      if (node && document.activeElement !== node) {
        node.focus();
        if (typeof node.select === 'function') node.select();
      }
    });
  }, []);

  // Callback ref: TokenSearchForm is lazy-loaded, so focus the input as soon as
  // the node attaches (page load / navigation) instead of on mount.
  const attachTokenInputRef = useCallback((node) => {
    tokenInputRef.current = node;
    if (node && !hasAutoFocusedTokenRef.current) {
      hasAutoFocusedTokenRef.current = true;
      requestAnimationFrame(() => {
        if (tokenInputRef.current && document.activeElement !== tokenInputRef.current) {
          tokenInputRef.current.focus();
        }
      });
    }
  }, []);

  // Keep the token box as the active field: clicking empty space anywhere on the
  // page returns focus to it, so the next token can be typed without hunting for
  // the field. Clicks on other controls (inputs, buttons, links, labels) and the
  // Photo Studio overlay are left alone.
  useEffect(() => {
    const container = pageContainerRef.current;
    if (!container) return undefined;

    // Only devices with a precise pointer (mouse/trackpad) get the
    // click-anywhere-to-refocus behaviour; on touch it would pop the keyboard
    // on every background tap.
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && !window.matchMedia('(pointer: fine)').matches) {
      return undefined;
    }

    const handleMouseDown = (e) => {
      if (editorOpen) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (target.closest('input, textarea, select, button, a, label, [contenteditable="true"], [role="dialog"], [data-no-refocus]')) return;
      focusTokenInput();
    };

    container.addEventListener('mousedown', handleMouseDown);
    return () => container.removeEventListener('mousedown', handleMouseDown);
  }, [editorOpen, focusTokenInput]);

  // Initialize progressive loading for development insights
  const progressiveLoading = useProgressiveLoading([
    { name: 'PhotoTestingLayout', loader: componentDefinitions.PhotoTestingLayout.loader },
    { name: 'TestResultForm', loader: componentDefinitions.TestResultForm.loader },
    { name: 'TokenSearchForm', loader: componentDefinitions.TokenSearchForm.loader },
    { name: 'Header', loader: componentDefinitions.Header.loader },
    { name: 'GridOverlay', loader: componentDefinitions.GridOverlay.loader }
  ], {
    batchSize: 2,
    delay: 50,
    enableMemoryOptimization: true
  });
  
  // Performance monitoring and bundle analysis (run once on mount)
  useEffect(() => {
    analyzeBundleSize();
    preloadCriticalComponents();
  }, []);

  useEffect(() => {
    if (process.env.NODE_ENV === 'development') {
      console.log('📊 Progressive Loading Progress:', progressiveLoading.loadingState.progress + '%');
    }
  }, [progressiveLoading.loadingState.progress]);

  const handleSearchAndRefocus = useCallback(async () => {
    const query = String(tokenNo ?? '').trim();
    if (!query) {
      focusTokenInput();
      return;
    }
    await handleTokenSearch(query);
    // Clear the input for the next token; the card keeps the loaded record
    // (it renders from formData.tokenNo, not this input state).
    dispatch({ type: 'SET_TOKEN_NO', payload: '' });
    focusTokenInput();
  }, [handleTokenSearch, tokenNo, focusTokenInput, dispatch]);

  // Enter in the token box runs the Add action.
  const handleKeyDown = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    handleSearchAndRefocus();
  };

  const handleReset = useCallback(() => {
    resetForm();
    focusTokenInput();
  }, [resetForm, focusTokenInput]);

  const handleTokenNoChange = useCallback((value) => {
    dispatch({ type: 'SET_TOKEN_NO', payload: value });
  }, [dispatch]);

  const handlePhotoChange = useCallback((file) => {
    if (!file) {
      dispatch({ type: 'UPDATE_FORM_DATA', payload: { photoUrl: null } });
      setOriginalPhotoUrl(null);
      setStudioAdjustments(null);
      setPhotoScale(1);
      setArrows([]);
      return;
    }

    if (!file.type.startsWith('image/')) {
      alert('Please choose an image file (PNG, JPG or WEBP).');
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      setOriginalPhotoUrl(event.target.result);
      setStudioAdjustments(null);
      dispatch({ type: 'UPDATE_FORM_DATA', payload: { photoUrl: event.target.result } });
      setPhotoScale(1);
      setArrows(createDefaultArrows());
    };
    reader.onerror = () => alert('Could not read the selected file.');
    reader.readAsDataURL(file);
  }, [dispatch]);

  // Clear annotations and the Studio edit history whenever the photo is gone
  // (e.g. after a token reset).
  useEffect(() => {
    if (!formData.photoUrl) {
      setArrows([]);
      setOriginalPhotoUrl(null);
      setStudioAdjustments(null);
    }
  }, [formData.photoUrl]);

  const handleArrowChange = useCallback((id, patch) => {
    setArrows((prev) => prev.map((arrow) => (arrow.id === id ? { ...arrow, ...patch } : arrow)));
  }, []);

  const handleZoomIn = useCallback(() => {
    setPhotoScale((scale) => Math.min(MAX_PHOTO_SCALE, Math.round((scale + PHOTO_SCALE_STEP) * 100) / 100));
  }, []);

  const handleZoomOut = useCallback(() => {
    setPhotoScale((scale) => Math.max(MIN_PHOTO_SCALE, Math.round((scale - PHOTO_SCALE_STEP) * 100) / 100));
  }, []);

  const handleOpenEditor = useCallback(() => {
    if (!formData.photoUrl) return;
    setEditorOpen(true);
  }, [formData.photoUrl]);

  const handleApplyEdited = useCallback((dataUrl, meta) => {
    dispatch({ type: 'UPDATE_FORM_DATA', payload: { photoUrl: dataUrl } });
    if (meta && meta.adjustments) setStudioAdjustments(meta.adjustments);
    setPhotoScale(1);
    setEditorOpen(false);
  }, [dispatch]);

  const handlePrint = useCallback(async () => {
    try {
      const { printPhotoData } = await loadUtility('printUtils');

      const spot =
        magnifier.enabled && magnifier.selection && magnifier.image && magnifier.natural
          ? {
              selection: magnifier.selection,
              zoom: magnifier.zoom,
              highlightSize: magnifier.highlightSize,
              magnifierSize: magnifier.magnifierSize,
              previewScale: magnifier.previewScale,
              previewArea: magnifier.previewArea,
              image: magnifier.image,
              natural: magnifier.natural,
            }
          : null;

      const printData = {
        ...formData,
        photoUrl: formData.photoUrl || null,
        photoScale,
        arrows,
        spot,
      };

      printPhotoData(printData, printCompany);
    } catch (error) {
      console.error('Error preparing print data:', error);
      alert('Error preparing print data. Please try again.');
    } finally {
      focusTokenInput();
    }
  }, [
    formData,
    photoScale,
    arrows,
    focusTokenInput,
    printCompany,
    magnifier.enabled,
    magnifier.selection,
    magnifier.image,
    magnifier.natural,
    magnifier.zoom,
    magnifier.highlightSize,
    magnifier.magnifierSize,
    magnifier.previewScale,
    magnifier.previewArea,
  ]);

  return (
    <Suspense fallback={<LoadingFallback progress={progressiveLoading.loadingState.progress} />}>
      <div ref={pageContainerRef}>
        <PhotoTestingLayoutWithFallback
          onPrint={handlePrint}
          tokenNo={tokenNo}
          onTokenNoChange={handleTokenNoChange}
          onTokenSearch={handleSearchAndRefocus}
          onResetForm={handleReset}
          onKeyDown={handleKeyDown}
          tokenInputRef={attachTokenInputRef}
          formData={formData}
          onPhotoChange={handlePhotoChange}
          photoScale={photoScale}
          onZoomIn={handleZoomIn}
          onOpenPvcTemplate={() => setPvcOpen(true)}
          onZoomOut={handleZoomOut}
          onEditImage={handleOpenEditor}
          arrows={arrows}
          onArrowChange={handleArrowChange}
          magnifier={magnifier}
          // Pass enhanced lazy-loaded components with fallbacks
          components={{
            TestResultForm: TestResultFormWithFallback,
            TokenSearchForm: TokenSearchFormWithFallback,
            Header: HeaderWithFallback,
            GridOverlay: GridOverlayWithFallback
          }}
          // Progressive loading state for development insights
          loadingState={progressiveLoading.loadingState}
        />

        {/* Photo Studio editor overlay */}
        {editorOpen && formData.photoUrl && (
          <div className="fixed inset-0 z-[100] flex flex-col bg-black/60 sm:p-4">
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-white shadow-2xl sm:rounded-xl">
              <Suspense fallback={<LoadingFallback progress={0} />}>
                <LazyPhotoStudioEditor
                  embedded
                  initialFile={originalPhotoUrl || formData.photoUrl}
                  initialAdjustments={studioAdjustments}
                  onApply={handleApplyEdited}
                  onClose={() => setEditorOpen(false)}
                />
              </Suspense>
            </div>
          </div>
        )}

      <PVCCardDialog
        open={pvcOpen}
        photoUrl={formData.photoUrl}
        formData={formData}
        onClose={() => setPvcOpen(false)}
      />

        {/* Development insights */}
        {process.env.NODE_ENV === 'development' && (
          <div className="fixed bottom-4 right-4 bg-gray-900 text-white p-2 rounded text-xs">
            <div>Loading: {progressiveLoading.loadingState.progress}%</div>
            <div>Loaded: {progressiveLoading.loadingState.loaded.size}/{Object.keys(componentDefinitions).length}</div>
            {progressiveLoading.hasErrors && (
              <div className="text-red-400">Errors: {progressiveLoading.loadingState.failed.size}</div>
            )}
          </div>
        )}
      </div>
    </Suspense>
  );
};

export default PhotoTesting;
