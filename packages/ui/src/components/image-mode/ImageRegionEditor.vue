<template>
  <NCard
    v-if="src"
    class="image-region-editor"
    size="small"
    data-testid="image-region-editor"
  >
    <template #header>
      <NFlex justify="space-between" align="center" :wrap="false">
        <NText strong>{{ t('imageWorkspace.localEdit.title') }}</NText>
        <NFlex :size="6" align="center">
          <NTag v-if="hasSelection" size="small" :bordered="false">
            {{ t('imageWorkspace.localEdit.selection', selectionLabel) }}
          </NTag>
          <NButton
            v-if="hasSelection"
            size="tiny"
            quaternary
            data-testid="image-region-clear"
            @click="clearSelection"
          >
            {{ t('imageWorkspace.localEdit.clearSelection') }}
          </NButton>
        </NFlex>
      </NFlex>
    </template>
    <NText depth="3" class="image-region-hint">
      {{ t('imageWorkspace.localEdit.description') }}
    </NText>
    <div
      ref="stageRef"
      class="image-region-stage"
      :style="{ height: `${stageHeight}px` }"
      data-testid="image-region-stage"
      @pointerdown.prevent="handlePointerDown"
      @pointermove.prevent="handlePointerMove"
      @pointerup.prevent="handlePointerUp"
      @pointercancel.prevent="handlePointerUp"
    >
      <img
        class="image-region-image"
        :src="src"
        :alt="t('imageWorkspace.localEdit.title')"
        draggable="false"
        :style="imageTransformStyle"
        @load="handleImageLoad"
      />
      <svg
        v-if="overlayPoints"
        class="image-region-overlay"
        :viewBox="`0 0 ${Math.max(1, stageWidth)} ${Math.max(1, stageHeight)}`"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <polygon
          :points="overlayPoints"
          fill="rgba(32, 128, 214, 0.18)"
          stroke="rgba(32, 128, 214, 0.95)"
          stroke-width="1.5"
          vector-effect="non-scaling-stroke"
        />
      </svg>
      <div class="image-region-crosshair" aria-hidden="true" />
    </div>
    <NFlex class="image-region-controls" align="center" :size="10" wrap>
      <NText depth="3" class="image-region-dimensions">
        {{ t('imageWorkspace.localEdit.sourceDimensions', imageMeta) }}
      </NText>
      <NSlider
        class="image-region-zoom"
        :value="zoom"
        :min="1"
        :max="4"
        :step="0.05"
        :tooltip="false"
        data-testid="image-region-zoom"
        @update:value="value => zoom = value"
      />
      <NButton size="tiny" secondary data-testid="image-region-rotate" @click="rotateView">
        {{ t('imageWorkspace.localEdit.rotate') }} {{ rotation }}°
      </NButton>
      <NButton size="tiny" quaternary data-testid="image-region-reset" @click="resetView">
        {{ t('imageWorkspace.localEdit.resetView') }}
      </NButton>
    </NFlex>
    <NText v-if="selectionClipped" depth="3" class="image-region-status">
      {{ t('imageWorkspace.localEdit.selectionClipped') }}
    </NText>
    <NText v-else-if="!hasSelection" depth="3" class="image-region-status">
      {{ t('imageWorkspace.localEdit.drawHint') }}
    </NText>
  </NCard>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NCard, NFlex, NSlider, NTag, NText } from 'naive-ui'
import {
  mapViewportPointToImagePoint,
  type ImageEditSelection,
} from '@prompt-optimizer/core'

const props = withDefaults(defineProps<{
  src?: string | null
  modelValue?: ImageEditSelection | null
  selectionClipped?: boolean
}>(), {
  src: null,
  modelValue: null,
  selectionClipped: false,
})

const emit = defineEmits<{
  'update:modelValue': [selection: ImageEditSelection | null]
}>()

const { t } = useI18n()
const stageRef = ref<HTMLDivElement | null>(null)
const stageWidth = ref(0)
const stageHeight = ref(320)
const imageMeta = ref({ width: 0, height: 0, naturalWidth: 0, naturalHeight: 0 })
const zoom = ref(1)
const rotation = ref(0)
const dragging = ref(false)
const dragStart = ref<{ x: number; y: number } | null>(null)
const dragCurrent = ref<{ x: number; y: number } | null>(null)
let resizeObserver: ResizeObserver | null = null

const hasSelection = computed(() => Boolean(
  props.modelValue
  && props.modelValue.width > 0
  && props.modelValue.height > 0,
))

const selectionLabel = computed(() => ({
  width: Math.max(1, Math.round(props.modelValue?.width ?? 0)),
  height: Math.max(1, Math.round(props.modelValue?.height ?? 0)),
}))

const selectedImage = computed(() => ({
  imageWidth: imageMeta.value.width,
  imageHeight: imageMeta.value.height,
  viewportWidth: stageWidth.value,
  viewportHeight: stageHeight.value,
  zoom: zoom.value,
  rotation: rotation.value,
  devicePixelRatio: globalThis.devicePixelRatio || 1,
  pointSpace: 'css' as const,
}))

const imageTransformStyle = computed(() => ({
  transform: `rotate(${rotation.value}deg) scale(${zoom.value})`,
}))

const forwardPoint = (point: { x: number; y: number }) => {
  const mapping = selectedImage.value
  const fitScale = Math.min(
    mapping.viewportWidth / mapping.imageWidth,
    mapping.viewportHeight / mapping.imageHeight,
  )
  const scale = fitScale * mapping.zoom
  const dx = (point.x - mapping.imageWidth / 2) * scale
  const dy = (point.y - mapping.imageHeight / 2) * scale
  const radians = (mapping.rotation * Math.PI) / 180
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)
  return {
    x: mapping.viewportWidth / 2 + dx * cos - dy * sin,
    y: mapping.viewportHeight / 2 + dx * sin + dy * cos,
  }
}

const selectionToOverlay = (selection: ImageEditSelection | null) => {
  if (!selection || !imageMeta.value.width || !stageWidth.value) return null
  const points = [
    { x: selection.x, y: selection.y },
    { x: selection.x + selection.width, y: selection.y },
    { x: selection.x + selection.width, y: selection.y + selection.height },
    { x: selection.x, y: selection.y + selection.height },
  ].map(forwardPoint)
  return points.map(point => `${point.x},${point.y}`).join(' ')
}

const dragSelection = computed<ImageEditSelection | null>(() => {
  if (!dragStart.value || !dragCurrent.value || !imageMeta.value.width) return null
  const first = mapViewportPointToImagePoint(dragStart.value, selectedImage.value, { clamp: true })
  const second = mapViewportPointToImagePoint(dragCurrent.value, selectedImage.value, { clamp: true })
  const width = Math.abs(second.x - first.x)
  const height = Math.abs(second.y - first.y)
  if (width < 1 || height < 1) return null
  return {
    x: Math.min(first.x, second.x),
    y: Math.min(first.y, second.y),
    width,
    height,
    unit: 'pixel',
  }
})

const overlayPoints = computed(() => {
  const selection = dragging.value
    ? dragSelection.value
    : props.modelValue
  return selectionToOverlay(selection)
})

const updateStageSize = () => {
  const stage = stageRef.value
  if (!stage) return
  stageWidth.value = stage.clientWidth
  const imageWidth = imageMeta.value.width
  const imageHeight = imageMeta.value.height
  stageHeight.value = imageWidth && imageHeight
    ? Math.max(1, Math.min(420, (stage.clientWidth * imageHeight) / imageWidth))
    : 320
}

const handleImageLoad = (event: Event) => {
  const image = event.target as HTMLImageElement
  imageMeta.value = {
    width: image.naturalWidth,
    height: image.naturalHeight,
    naturalWidth: image.naturalWidth,
    naturalHeight: image.naturalHeight,
  }
  updateStageSize()
}

const pointerPoint = (event: PointerEvent) => {
  const stage = stageRef.value
  if (!stage) return { x: 0, y: 0 }
  const rect = stage.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

const handlePointerDown = (event: PointerEvent) => {
  if (!imageMeta.value.width) return
  const stage = stageRef.value
  stage?.setPointerCapture?.(event.pointerId)
  dragging.value = true
  dragStart.value = pointerPoint(event)
  dragCurrent.value = dragStart.value
}

const handlePointerMove = (event: PointerEvent) => {
  if (!dragging.value) return
  dragCurrent.value = pointerPoint(event)
}

const handlePointerUp = (event: PointerEvent) => {
  if (!dragging.value) return
  const stage = stageRef.value
  stage?.releasePointerCapture?.(event.pointerId)
  dragging.value = false
  const selection = dragSelection.value
  dragStart.value = null
  dragCurrent.value = null
  emit('update:modelValue', selection)
}

const clearSelection = () => {
  emit('update:modelValue', null)
}

const rotateView = () => {
  rotation.value = (rotation.value + 90) % 360
}

const resetView = () => {
  zoom.value = 1
  rotation.value = 0
}

watch(() => props.src, () => {
  imageMeta.value = { width: 0, height: 0, naturalWidth: 0, naturalHeight: 0 }
  zoom.value = 1
  rotation.value = 0
  updateStageSize()
})

onMounted(() => {
  updateStageSize()
  if (typeof ResizeObserver !== 'undefined' && stageRef.value) {
    resizeObserver = new ResizeObserver(updateStageSize)
    resizeObserver.observe(stageRef.value)
  }
  window.addEventListener('resize', updateStageSize)
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  window.removeEventListener('resize', updateStageSize)
})
</script>

<style scoped>
.image-region-editor { width: 100%; }
.image-region-hint { display: block; margin-bottom: 8px; font-size: 12px; }
.image-region-stage {
  position: relative;
  overflow: hidden;
  border-radius: 8px;
  background:
    linear-gradient(45deg, rgba(127, 127, 127, 0.12) 25%, transparent 25%),
    linear-gradient(-45deg, rgba(127, 127, 127, 0.12) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, rgba(127, 127, 127, 0.12) 75%),
    linear-gradient(-45deg, transparent 75%, rgba(127, 127, 127, 0.12) 75%);
  background-size: 16px 16px;
  background-position: 0 0, 0 8px, 8px -8px, -8px 0;
  touch-action: none;
  cursor: crosshair;
  user-select: none;
}
.image-region-image {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  transform-origin: center;
  object-fit: contain;
  pointer-events: none;
}
.image-region-overlay { position: absolute; inset: 0; pointer-events: none; }
.image-region-crosshair { position: absolute; inset: 0; pointer-events: none; }
.image-region-controls { margin-top: 8px; }
.image-region-dimensions { font-size: 12px; white-space: nowrap; }
.image-region-zoom { flex: 1; min-width: 100px; max-width: 220px; }
.image-region-status { display: block; margin-top: 6px; font-size: 12px; }
</style>
