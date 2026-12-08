import type { SceneGraph } from '@pascal-app/editor'
import type { Metadata } from 'next'
import Link from 'next/link'
import { cache } from 'react'
import { AppCard, PRIMARY_PILL } from '@/components/app-shell'
import { ProjectPreview } from '@/components/project-preview'
import { getSceneOperations } from '@/lib/scene-store-server'
import { cn } from '@/lib/utils'

export const dynamic = 'force-dynamic'

interface PreviewScene {
  id: string
  name: string
  version: number
  graph: SceneGraph
}

const loadScene = cache(async (id: string): Promise<PreviewScene | null> => {
  const operations = await getSceneOperations()
  return (await operations.loadStoredScene(id)) as PreviewScene | null
})

export async function generateMetadata({
  params,
}: PageProps<'/project/[id]/preview'>): Promise<Metadata> {
  const { id } = await params
  const scene = await loadScene(id)
  return {
    title: scene ? `${scene.name} · Preview` : 'Preview',
    robots: { index: false },
  }
}

export default async function ProjectPreviewPage({
  params,
  searchParams,
}: PageProps<'/project/[id]/preview'>) {
  const [{ id }, { disable }] = await Promise.all([params, searchParams])
  const scene = await loadScene(id)

  if (!scene) {
    return (
      <AppCard>
        <h1 className="mt-6 font-semibold text-lg">Project not found</h1>
        <p className="mt-1 text-muted-foreground text-sm">
          There is no project with id <code className="font-mono">{id}</code> on this editor.
        </p>
        <Link className={cn(PRIMARY_PILL, 'mt-5')} href="/">
          All projects
        </Link>
      </AppCard>
    )
  }

  const rawDisable = Array.isArray(disable) ? disable.join(',') : (disable ?? '')
  const disablePostFx = rawDisable.split(',').some((part) => part.trim() === 'postFx')

  return (
    <ProjectPreview
      disablePostFx={disablePostFx}
      graph={scene.graph}
      id={scene.id}
      initialVersion={scene.version}
      name={scene.name}
    />
  )
}
