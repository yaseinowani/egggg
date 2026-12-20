import * as THREE from 'three';

export interface WarmupOptions {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.Camera;
  deferredObjects?: THREE.Object3D[];
  textures?: THREE.Texture[];
}

export async function warmupShaders({
  renderer,
  scene,
  camera,
  deferredObjects = [],
  textures = [],
}: WarmupOptions): Promise<void> {
  const savedState: Array<{
    obj: THREE.Object3D;
    visible: boolean;
    frustumCulled: boolean;
  }> = [];

  const liveVisibleLights = new Set<THREE.Light>();
  scene.traverseVisible((obj) => {
    if (obj instanceof THREE.Light) liveVisibleLights.add(obj);
  });

  const stagingGroup = new THREE.Group();
  stagingGroup.name = '_ShaderWarmupStaging';
  for (const obj of deferredObjects) {
    if (!obj.parent) stagingGroup.add(obj);
  }
  if (stagingGroup.children.length > 0) scene.add(stagingGroup);

  try {
    scene.traverse((obj) => {
      if (obj instanceof THREE.Light) {
        if (obj.visible && !liveVisibleLights.has(obj)) {
          savedState.push({
            obj,
            visible: obj.visible,
            frustumCulled: obj.frustumCulled,
          });
          obj.visible = false;
        }
        return;
      }
      if (obj instanceof THREE.Camera) return;
      if (!obj.visible || obj.frustumCulled) {
        savedState.push({
          obj,
          visible: obj.visible,
          frustumCulled: obj.frustumCulled,
        });
        obj.visible = true;
        obj.frustumCulled = false;
      }
    });

    for (const tex of textures) {
      renderer.initTexture(tex);
    }

    await renderer.compileAsync(scene, camera);
    renderer.render(scene, camera);

    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  } finally {
    for (const entry of savedState) {
      entry.obj.visible = entry.visible;
      entry.obj.frustumCulled = entry.frustumCulled;
    }
    if (stagingGroup.parent) {
      for (const child of [...stagingGroup.children]) stagingGroup.remove(child);
      scene.remove(stagingGroup);
    }
  }
}
