'use client'

import { initSpatialGridSync, useScene } from '@pascal-app/core'
import {
  applySceneGraphToEditor,
  ParametricViewerRooms,
  type SceneGraph,
  useViewerFloorDisplay,
  ViewerSceneHeader,
  ViewerStage,
  type ViewerStageMode,
} from '@pascal-app/editor'
import { InteractiveSystem, SceneEnvironment, useViewer, Viewer } from '@pascal-app/viewer'
import { Component, type ReactNode, useEffect, useRef, useState } from 'react'
import { EmbedCameraControls } from '@/components/embed-camera-controls'
import type { PersistedSceneGraph } from '@/lib/scene-signature'
import { cn } from '@/lib/utils'

interface ProjectPreviewProps {
  id: string
  name: string
  graph: SceneGraph
  initialVersion: number
  disablePostFx?: boolean
}

interface LiveSceneEvent {
  sceneId: string
  version: number
  graph: PersistedSceneGraph
}

const THREE_D_ONLY = ['3d'] as const
// Where Preview puts its 3D/2D switcher.
const SWITCHER_POSITION =
  'top-28 right-4 left-auto translate-x-0 md:top-4 md:right-auto md:left-1/2 md:-translate-x-1/2'

const WALL_MODE_OPTIONS = [
  { id: 'cutaway', label: 'Cutaway' },
  { id: 'up', label: 'Full height' },
  { id: 'down', label: 'Low' },
] as const

/**
 * Lightweight read-only project preview at `/project/[id]/preview`, combining
 * the embed header/2D switcher UI with bare-view orbit controls and SSE updates.
 */
export function ProjectPreview({
  id,
  name,
  graph,
  initialVersion,
  disablePostFx = false,
}: ProjectPreviewProps) {
  const [loaded, setLoaded] = useState(false)
  const [sceneReady, setSceneReady] = useState(false)
  const [mode, setMode] = useState<ViewerStageMode>('3d')
  const versionRef = useRef(initialVersion)
  const levelId = useViewer((s) => s.selection.levelId)
  const wallMode = useViewer((s) => s.wallMode)
  const hasFloorplan = useScene((s) => Object.values(s.nodes).some((node) => node.type === 'level'))

  useEffect(() => {
    const previousLevelMode = useViewer.getState().levelMode
    const previousShadows = useViewer.getState().shadows
    versionRef.current = initialVersion
    useScene.getState().unloadScene()
    applySceneGraphToEditor(graph)
    useViewer.getState().setSelection({ levelId: null, zoneId: null, selectedIds: [] })
    useViewer.getState().setLevelMode('stacked')
    useViewer.getState().setTextures(true)
    useViewer.getState().setShadows(false)
    const stopSpatialSync = initSpatialGridSync()
    setLoaded(true)
    return () => {
      stopSpatialSync()
      useViewer.getState().setLevelMode(previousLevelMode)
      useViewer.getState().setShadows(previousShadows)
      useScene.getState().unloadScene()
    }
  }, [graph, initialVersion])

  useEffect(() => {
    useViewer.getState().setLevelMode(levelId ? 'solo' : 'stacked')
  }, [levelId])

  useViewerFloorDisplay()

  useEffect(() => {
    const source = new EventSource(`/api/scenes/${id}/events`)

    source.addEventListener('scene', (event) => {
      let payload: LiveSceneEvent
      try {
        payload = JSON.parse((event as MessageEvent<string>).data) as LiveSceneEvent
      } catch {
        return
      }
      if (payload.sceneId !== id) return
      if (payload.version <= versionRef.current) return

      versionRef.current = payload.version
      applySceneGraphToEditor(payload.graph)
    })

    return () => source.close()
  }, [id])

  const stageMode = hasFloorplan ? mode : '3d'

  return (
    <div className="dark relative h-screen w-screen overflow-hidden bg-neutral-100 text-foreground">
      <ViewerSceneHeader backHref={null} projectName={name} />

      {stageMode === '3d' && (
        <div className="dark pointer-events-auto absolute bottom-4 left-1/2 z-20 -translate-x-1/2 sm:bottom-6">
          <div
            aria-label="Wall display mode"
            className="corner-smooth inline-flex items-center gap-1 rounded-2xl border border-border/40 bg-background/95 p-1 shadow-elevation-4 backdrop-blur-xl"
            role="radiogroup"
          >
            {WALL_MODE_OPTIONS.map((option) => {
              const active = wallMode === option.id
              return (
                <button
                  aria-checked={active}
                  className={cn(
                    'rounded-xl px-3 py-1.5 font-medium text-xs transition-colors',
                    active
                      ? 'bg-white/15 text-foreground'
                      : 'text-muted-foreground hover:bg-white/5 hover:text-foreground',
                  )}
                  key={option.id}
                  onClick={() => useViewer.getState().setWallMode(option.id)}
                  role="radio"
                  type="button"
                >
                  {option.label}
                </button>
              )
            })}
          </div>
        </div>
      )}

      <ViewerErrorBoundary>
        {loaded && (
          <ViewerStage
            className="absolute inset-0"
            mode={stageMode}
            modes={hasFloorplan ? undefined : THREE_D_ONLY}
            onModeChange={setMode}
            showCompass={hasFloorplan}
            showSwitcher={hasFloorplan}
            switcherClassName={SWITCHER_POSITION}
          >
            <Viewer
              daylightIndoorEnv={1}
              defaultRender={{ shading: 'rendered', textures: true }}
              disablePostFx={disablePostFx}
              onSceneReadyChange={setSceneReady}
              renderContext="viewer"
              sceneReadyKey={id}
              selectionManager="custom"
              useBvh={false}
            >
              <SceneEnvironment />
              <ParametricViewerRooms />
              <InteractiveSystem />
              <EmbedCameraControls
                dollyToCursor
                focusOnDoubleClick
                minDistance={0.5}
                sceneReady={sceneReady}
                selectable={false}
              />
            </Viewer>
          </ViewerStage>
        )}
      </ViewerErrorBoundary>
    </div>
  )
}

class ViewerErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="flex h-full w-full items-center justify-center p-6 text-center">
        <p className="max-w-sm text-neutral-600 text-sm">
          This project could not be shown in 3D here. Try a browser with hardware acceleration
          turned on.
        </p>
      </div>
    )
  }
}
