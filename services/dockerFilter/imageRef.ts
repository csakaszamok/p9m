/**
 * A sandbox's container is made by its image's id, not by its name: with Docker's containerd image store a list of
 * containers looks the name of each one's image up again on the disk, seconds with a few hundred containers, and not for
 * one made by the id. The name it was asked for goes into a label, which only the filter writes (labelsOf refuses it).
 */
import type { Labels } from './refused'

export const IMAGE_REF = 'p9m.image_ref'

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/
export const isImageId = (image: unknown): image is string => typeof image === 'string' && IMAGE_ID.test(image)

/**
 * The name of the image a container was made on. The label counts only where Docker has an id: on a container made by a
 * name (before this, or with DOCKER_RULES at report or off) it is not the filter's.
 */
export const madeOn = (labels: Labels, image: unknown): unknown => (isImageId(image) ? labels[IMAGE_REF] ?? image : image)
