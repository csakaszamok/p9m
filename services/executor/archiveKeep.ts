import { archiveKeepMs } from '../archiveKeep'
import { keepClock, WEEK } from './keepClock'

/** ARCHIVE_KEEP's: nothing goes for a week after it was set or changed */
export const { deletedOn, look } = keepClock('archive-keep.json', () => archiveKeepMs(), () => WEEK)
