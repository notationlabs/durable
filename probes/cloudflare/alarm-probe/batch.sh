#!/bin/bash
# usage: batch.sh label timeout set...  (each set once, in order)
label=$1; to=$2; shift 2
for s in "$@"; do ./run.sh $s $to; done 2>&1 | tee -a out/batch-$label.txt
