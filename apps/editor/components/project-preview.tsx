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
  const hasFloorplan = useScene((s) => Object.values(s.nodes).some((node) => node.type === 'level'))

  useEffect(() => {
    const previousLevelMode = useViewer.getState().levelMode
    versionRef.current = initialVersion
    useScene.getState().unloadScene()
    applySceneGraphToEditor(graph)
    useViewer.getState().setSelection({ levelId: null, zoneId: null, selectedIds: [] })
    useViewer.getState().setLevelMode('stacked')
    useViewer.getState().setTextures(true)
    const stopSpatialSync = initSpatialGridSync()
    setLoaded(true)
    return () => {
      stopSpatialSync()
      useViewer.getState().setLevelMode(previousLevelMode)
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

  return (
    <div className="dark relative h-screen w-screen overflow-hidden bg-neutral-100 text-foreground">
      <ViewerSceneHeader backHref={null} projectName={name} />

      <ViewerErrorBoundary>
        {loaded && (
          <ViewerStage
            className="absolute inset-0"
            mode={hasFloorplan ? mode : '3d'}
            modes={hasFloorplan ? undefined : THREE_D_ONLY}
            onModeChange={setMode}
            showCompass={hasFloorplan}
            showSwitcher={hasFloorplan}
            switcherClassName={SWITCHER_POSITION}
          >
            <Viewer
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
              <EmbedCameraControls sceneReady={sceneReady} selectable={false} />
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
