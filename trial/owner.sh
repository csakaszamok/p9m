#!/bin/bash
sed '/^# ---- 6\. /,$d' tests/pool.sh > tests/pool-owner.sh; cat trial/owner-loop.sh >> tests/pool-owner.sh; exec bash tests/pool-owner.sh
