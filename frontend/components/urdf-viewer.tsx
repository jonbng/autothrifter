"use client"

import { useEffect, useRef, useState } from "react"
import * as THREE from "three"
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js"
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js"
import URDFLoader, { type URDFRobot } from "urdf-loader"

type Props = {
  /** Absolute URL (served by Next.js) to the URDF file. */
  url: string
  /** Up axis of the URDF. Defaults to "Z" which matches most ROS URDFs. */
  up?: "Y" | "Z"
  /**
   * Live joint positions keyed by the lerobot motor name (joint_1 … joint_6,
   * gripper). The viewer maps these onto the URDF's joint names (joint1 …,
   * gripper_left, gripper_right) and applies them each time the map changes.
   */
  jointPositions?: Record<string, number>
  className?: string
}

/** Prismatic gripper travel in meters: see urdf `gripper_left` limits. */
const GRIPPER_TRAVEL = 0.045

/**
 * Map lerobot motor readings onto the URDF joint value dict.
 *
 * Motor names use an underscore (`joint_1`); the URDF drops it (`joint1`).
 * The gripper.pos is normalized 0 (open) -> 1 (closed) and has to drive two
 * symmetric prismatic joints in the URDF.
 */
function mapMotorsToUrdf(
  positions: Record<string, number>
): Record<string, number> {
  const out: Record<string, number> = {}
  for (let i = 1; i <= 6; i++) {
    const motor = `joint_${i}`
    if (motor in positions) out[`joint${i}`] = positions[motor]
  }
  if ("gripper" in positions) {
    const normalized = Math.max(0, Math.min(1, positions.gripper))
    const travel = -GRIPPER_TRAVEL * normalized
    out.gripper_left = travel
    out.gripper_right = travel
  }
  return out
}

export function URDFViewer({ url, up = "Z", jointPositions, className }: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const robotRef = useRef<URDFRobot | null>(null)
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading")
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    // --- Scene / camera / renderer ---------------------------------------
    const scene = new THREE.Scene()
    scene.background = new THREE.Color(0xf4f4f5)

    const camera = new THREE.PerspectiveCamera(
      50,
      container.clientWidth / container.clientHeight,
      0.01,
      100
    )
    if (up === "Z") camera.up.set(0, 0, 1)
    camera.position.set(0.8, -0.8, 0.6)

    const renderer = new THREE.WebGLRenderer({ antialias: true })
    renderer.setPixelRatio(window.devicePixelRatio)
    renderer.setSize(container.clientWidth, container.clientHeight)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = THREE.PCFSoftShadowMap
    container.appendChild(renderer.domElement)

    // --- Lighting ---------------------------------------------------------
    scene.add(new THREE.HemisphereLight(0xffffff, 0xcfd3da, 1.1))

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.6)
    keyLight.position.set(2, 3, 4)
    keyLight.castShadow = true
    keyLight.shadow.mapSize.set(2048, 2048)
    keyLight.shadow.camera.near = 0.1
    keyLight.shadow.camera.far = 15
    keyLight.shadow.camera.left = -2
    keyLight.shadow.camera.right = 2
    keyLight.shadow.camera.top = 2
    keyLight.shadow.camera.bottom = -2
    scene.add(keyLight)

    const fillLight = new THREE.DirectionalLight(0xffffff, 0.4)
    fillLight.position.set(-3, -2, 1)
    scene.add(fillLight)

    // --- Ground + grid ----------------------------------------------------
    const grid = new THREE.GridHelper(2, 20, 0x9ca3af, 0xd4d4d8)
    // GridHelper is drawn in the XZ plane. If up is Z, rotate it into XY.
    if (up === "Z") grid.rotation.x = Math.PI / 2
    ;(grid.material as THREE.Material).transparent = true
    ;(grid.material as THREE.Material).opacity = 0.6
    scene.add(grid)

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(4, 4),
      new THREE.ShadowMaterial({ opacity: 0.18 })
    )
    if (up === "Z") ground.rotation.x = -Math.PI // keep normal pointing +Z
    else ground.rotation.x = -Math.PI / 2
    ground.receiveShadow = true
    scene.add(ground)

    // --- Controls ---------------------------------------------------------
    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.1
    controls.target.set(0, 0, up === "Z" ? 0.15 : 0)
    controls.update()

    // --- URDF loading -----------------------------------------------------
    const manager = new THREE.LoadingManager()
    const loader = new URDFLoader(manager)

    // The URDF references meshes like "meshes/visual/base_link.glb" — relative
    // to the URDF's own directory. urdf-loader will compute that automatically
    // from the URL passed to .load(), so we don't need to set workingPath.

    loader.loadMeshCb = (path, mgr, done) => {
      // All visual meshes in this URDF are .glb
      if (path.toLowerCase().endsWith(".glb") || path.toLowerCase().endsWith(".gltf")) {
        const gltf = new GLTFLoader(mgr)
        gltf.load(
          path,
          (result) => done(result.scene),
          undefined,
          (err) => done(null as unknown as THREE.Object3D, err as Error)
        )
        return
      }
      // Fall back to the built-in loaders (DAE / STL / OBJ) for anything else.
      loader.defaultMeshLoader(path, mgr, done)
    }

    let robot: URDFRobot | null = null
    let cancelled = false

    loader.load(
      url,
      (result) => {
        if (cancelled) return
        robot = result
        robotRef.current = robot
        robot.traverse((child) => {
          child.castShadow = true
          child.receiveShadow = true
        })
        scene.add(robot)

        // Frame the robot in view
        const box = new THREE.Box3().setFromObject(robot)
        if (!box.isEmpty()) {
          const size = box.getSize(new THREE.Vector3())
          const center = box.getCenter(new THREE.Vector3())
          const maxDim = Math.max(size.x, size.y, size.z)
          const dist = maxDim * 2.2
          camera.position.copy(center).add(new THREE.Vector3(dist, -dist, dist * 0.6))
          controls.target.copy(center)
          controls.update()

          // Place the ground plane at the bottom of the robot bbox
          if (up === "Z") ground.position.z = box.min.z
          else ground.position.y = box.min.y
        }
      },
      undefined,
      (err) => {
        console.error("URDF load failed", err)
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
          setStatus("error")
        }
      }
    )

    manager.onLoad = () => {
      if (!cancelled) setStatus("ready")
    }
    manager.onError = (itemUrl) => {
      if (!cancelled) {
        setError(`Failed to load asset: ${itemUrl}`)
        setStatus("error")
      }
    }

    // --- Resize -----------------------------------------------------------
    const onResize = () => {
      if (!container.clientWidth || !container.clientHeight) return
      camera.aspect = container.clientWidth / container.clientHeight
      camera.updateProjectionMatrix()
      renderer.setSize(container.clientWidth, container.clientHeight)
    }
    const resizeObserver = new ResizeObserver(onResize)
    resizeObserver.observe(container)

    // --- Render loop ------------------------------------------------------
    let raf = 0
    const tick = () => {
      raf = requestAnimationFrame(tick)
      controls.update()
      renderer.render(scene, camera)
    }
    tick()

    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      resizeObserver.disconnect()
      controls.dispose()
      if (robot) scene.remove(robot)
      robotRef.current = null
      scene.traverse((obj) => {
        if ((obj as THREE.Mesh).geometry) (obj as THREE.Mesh).geometry?.dispose()
        const mat = (obj as THREE.Mesh).material
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose())
        else if (mat) (mat as THREE.Material).dispose()
      })
      renderer.dispose()
      if (renderer.domElement.parentElement === container) {
        container.removeChild(renderer.domElement)
      }
    }
  }, [url, up])

  // Apply live joint positions whenever they change. This runs independently
  // from the scene-setup effect above so a 50Hz joint stream doesn't tear
  // down and rebuild the Three.js scene on every tick.
  useEffect(() => {
    const robot = robotRef.current
    if (!robot || !jointPositions) return
    if (status !== "ready") return
    const urdfValues = mapMotorsToUrdf(jointPositions)
    // Only forward joint names the URDF actually knows — unknown entries
    // would trigger a noisy warning inside urdf-loader on every tick.
    const filtered: Record<string, number> = {}
    for (const [name, value] of Object.entries(urdfValues)) {
      if (robot.joints[name]) filtered[name] = value
    }
    robot.setJointValues(filtered)
  }, [jointPositions, status])

  return (
    <div className={className ?? "relative h-full w-full"}>
      <div ref={containerRef} className="h-full w-full" />
      {status === "loading" && (
        <div className="text-muted-foreground pointer-events-none absolute inset-0 flex items-center justify-center text-xs">
          Loading robot…
        </div>
      )}
      {status === "error" && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-4 text-center text-xs text-red-600">
          {error ?? "Failed to load URDF"}
        </div>
      )}
    </div>
  )
}
